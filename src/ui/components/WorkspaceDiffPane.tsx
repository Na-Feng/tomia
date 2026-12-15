import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { ThreadItemRecord } from "../../types";
import { IconArrowLeft, IconBranch, IconCheck, IconCollapse, IconCopy, IconDiff, IconExpand, IconFailed, IconShieldCheck, IconImageOff, IconMention, IconMerge, IconRefresh, IconWorkflow, IconShow } from "../icons";
import { dispatchComposerCommand } from "../composerBridge";
import { store, useWorkbench } from "../store";
import { pushToast } from "../toast";
import { createSandboxPreview } from "../api";
import { isPreviewableImagePath } from "../markdown";
import { tokenizeCode, type CodeTokenKind } from "../codeHighlight";
import { useShikiLines, type ShikiToken } from "../shikiHighlight";
import { formatSmartDuration } from "../formatUtils";
import { MOD_KEY, Tooltip } from "./Overlay";
import { MascotEmpty } from "./TomiaMascot";
import { parseUnifiedDiff, type ParsedDiffRow } from "../diffParse";

const CollabDocInspector = lazy(() => import("./CollabDocInspector").then((m) => ({ default: m.CollabDocInspector })));
const PipelineRunInspector = lazy(() => import("./PipelineRunView").then((m) => ({ default: m.PipelineRunInspector })));
const AssistantPanel = lazy(() => import("./AssistantPanel").then((m) => ({ default: m.AssistantPanel })));

function collabDocTitle(item: ThreadItemRecord): string {
  if (item.data.card_kind === "plan") return "落地方案与清单";
  const passed = item.data.passed === true;
  const final = item.data.is_final === true;
  const round = Number(item.data.delivery_round ?? 1);
  return passed ? "终审通过交付报告" : final ? "终审未通过报告" : `终审报告 · 第 ${round} 次`;
}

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

function InspectorModeToggle({ mode, docAvailable, fileAvailable, previewAvailable, onDiff, onDoc, onFile, onPreview }: { mode: "diff" | "doc" | "file" | "preview"; docAvailable: boolean; fileAvailable: boolean; previewAvailable: boolean; onDiff: () => void; onDoc: () => void; onFile: () => void; onPreview: () => void }) {
  const btn = (active: boolean) => `h-6 rounded-md px-2 text-xs font-medium transition-colors cursor-pointer disabled:cursor-default disabled:opacity-45 ${active ? "bg-[var(--panel)] text-[var(--text)] surface-card" : "text-[var(--muted)] hover:text-[var(--text)]"}`;
  return (
    <div className="inline-flex shrink-0 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] p-1">
      <button type="button" onClick={onDiff} className={btn(mode === "diff")}>Diff</button>
      {fileAvailable && <button type="button" onClick={onFile} className={btn(mode === "file")}>文件</button>}
      {previewAvailable && <button type="button" onClick={onPreview} className={btn(mode === "preview")}>沙盒</button>}
      {(docAvailable || mode === "doc") && <button type="button" disabled={!docAvailable && mode !== "doc"} onClick={onDoc} className={btn(mode === "doc")}>方案报告</button>}
    </div>
  );
}

function InspectorTabs({ tab }: { tab: "changes" | "assistants" }) {
  const base = "h-8 flex-1 rounded-lg text-xs font-medium transition-colors cursor-pointer";
  const cls = (active: boolean) => `${base} ${active ? "bg-[var(--bg)] text-[var(--text)] ring-1 ring-[var(--border)]" : "text-[var(--muted)] hover:text-[var(--text)]"}`;
  return (
    <div className="flex shrink-0 gap-1 border-b border-[var(--border)] bg-[var(--panel)]/50 px-2 py-2">
      <button type="button" onClick={() => store.setInspectorTab("changes")} className={cls(tab === "changes")}>变更</button>
      <button type="button" onClick={() => store.setInspectorTab("assistants")} className={cls(tab === "assistants")}>助手</button>
    </div>
  );
}

export function WorkspaceDiffPane({ open, variant = "panel", maximized = false }: { open: boolean; variant?: "panel" | "drawer"; maximized?: boolean }) {
  const state = useWorkbench();
  const [dragging, setDragging] = useState(false);
  const [width, setWidth] = useState<number>(() => {
    const saved = typeof localStorage !== "undefined" ? Number(localStorage.getItem("tomia.diffWidth")) : 0;
    return saved >= 320 && saved <= 720 ? saved : 420;
  });
  const [confirmMerge, setConfirmMerge] = useState(false);
  const [merging, setMerging] = useState(false);
  const [mergeFeedback, setMergeFeedback] = useState<string | null>(null);
  const dragStartRef = useRef<{ x: number; w: number } | null>(null);

  function onResizeStart(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    dragStartRef.current = { x: e.clientX, w: width };
    setDragging(true);
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
  }

  function onResizeMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragStartRef.current) return;
    const delta = dragStartRef.current.x - e.clientX;
    const next = Math.max(320, Math.min(720, dragStartRef.current.w + delta));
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

  if (state.activeKind === "task") return shell(<TaskArtifactsPane key={state.taskDetail?.task.id ?? state.activeTaskId ?? "task"} variant={variant} maximized={maximized} />);

  if (state.activeKind === "thread" && state.inspector.tab === "assistants") {
    return shell(
      <>
        <div className="flex h-12 items-center justify-between gap-2 border-b border-[var(--border)] px-3">
          <div className="flex min-w-0 items-center gap-2">
            <InspectorBackButton visible={Boolean(maximized)} />
            <IconMention size={14} className="shrink-0 text-[var(--muted)]" />
            <span className="text-ui font-semibold">助手运行</span>
          </div>
          <InspectorMaximizeButton variant={variant} maximized={Boolean(maximized)} />
        </div>
        <InspectorTabs tab="assistants" />
        <div className="min-h-0 flex-1 overflow-hidden">
          <Suspense fallback={<div className="p-4 text-xs text-[var(--muted)]">正在加载…</div>}>
            <AssistantPanel />
          </Suspense>
        </div>
      </>
    );
  }

  const thread = state.activeThreadId ? state.threads.find((t) => t.id === state.activeThreadId) : undefined;
  const items = thread ? state.itemsByThread[thread.id] ?? [] : [];
  const collabDocs = items.filter((row) => row.kind === "assistant" && (row.data.card_kind === "plan" || row.data.card_kind === "delivery"));
  const inspectorContent = state.inspector.content;
  const docMode = inspectorContent.kind === "collab_doc";
  const fileMode = inspectorContent.kind === "file";
  const previewMode = inspectorContent.kind === "preview";
  const previewPath = fileMode ? inspectorContent.path : state.filePreview?.path;
  const fileAvailable = Boolean(previewPath);
  const showModeToggle = collabDocs.length > 0 || docMode || fileAvailable || previewMode;
  const latestDoc = collabDocs.at(-1);
  const changeAdditions = state.changes.reduce((sum, file) => sum + file.additions, 0);
  const changeDeletions = state.changes.reduce((sum, file) => sum + file.deletions, 0);
  const changeTotal = Math.max(1, changeAdditions + changeDeletions);


  function openLatestDoc() {
    if (!latestDoc) return;
    store.openInspectorDoc({ kind: "collab_doc", threadId: latestDoc.thread_id, itemSeq: latestDoc.seq, title: collabDocTitle(latestDoc) });
  }

  function openPreviewFile() {
    if (!previewPath) return;
    store.openInspectorDoc({ kind: "file", path: previewPath, ...(state.filePreview?.line ? { line: state.filePreview.line } : {}) });
  }

  function openFileSandbox() {
    if (!fileMode || !state.filePreview?.content) return;
    const lang = /\.svg$/i.test(state.filePreview.path) ? "svg" as const : "html" as const;
    if (lang === "svg" || /\.html?$/i.test(state.filePreview.path)) store.openSandboxPreview({ title: state.filePreview.path, lang, code: state.filePreview.content });
  }

  async function executeMerge() {
    if (!thread) return;
    setConfirmMerge(false);
    setMerging(true);
    setMergeFeedback(null);
    try {
      const res = await store.mergeWorktree(thread.id);
      setMergeFeedback(res.status === "merged" ? "已成功合入主分支" : `合入冲突：${res.message ?? ""}`);
    } catch (err) {
      setMergeFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setMerging(false);
    }
  }

  return shell(
    <>
      <div className="flex h-12 items-center justify-between gap-2 border-b border-[var(--border)] px-3">
        <div className="flex min-w-0 items-center gap-2">
          <InspectorBackButton visible={Boolean(maximized)} />
          {previewMode ? <IconShow size={14} className="shrink-0 text-[var(--muted)]" /> : docMode ? <IconWorkflow size={14} className="shrink-0 text-[var(--muted)]" /> : <IconDiff size={14} className="shrink-0 text-[var(--muted)]" />}
          <span className="min-w-0 truncate text-ui font-semibold">{previewMode ? inspectorContent.title : docMode ? inspectorContent.title : fileMode ? inspectorContent.path : `变更 (${state.changes.length})`}</span>
          {showModeToggle && <InspectorModeToggle mode={previewMode ? "preview" : docMode ? "doc" : fileMode ? "file" : "diff"} docAvailable={Boolean(latestDoc)} fileAvailable={fileAvailable} previewAvailable={previewMode || Boolean(fileMode && state.filePreview?.content && (/\.html?$/i.test(state.filePreview.path) || /\.svg$/i.test(state.filePreview.path)))} onPreview={openFileSandbox} onDiff={() => { store.showInspectorDiff(); if (fileMode && state.changes.some((file) => file.path === inspectorContent.path)) void store.selectFile(inspectorContent.path); }} onDoc={openLatestDoc} onFile={openPreviewFile} />}
          {!docMode && !fileMode && thread?.is_git !== false && state.branch && (
            <span className="flex h-6 min-w-0 items-center gap-1 truncate rounded-md bg-[var(--panel-alt)] px-2 font-mono text-xs text-[var(--muted)]">
              <IconBranch size={12} className="shrink-0" />
              <span className="truncate">{state.branch}</span>
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!docMode && !fileMode && !previewMode && thread?.workspace_mode === "worktree" && state.changes.length > 0 && (
            confirmMerge ? (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => void executeMerge()}
                  className="flex h-7 items-center gap-1 rounded-md bg-[var(--ok)] px-3 text-xs font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 active:scale-[0.97] cursor-pointer"
                >
                  <IconCheck size={12} />
                  <span>确认合入</span>
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmMerge(false)}
                  className="h-7 rounded-md border border-[var(--border)] px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] cursor-pointer"
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={merging}
                onClick={() => setConfirmMerge(true)}
                className="flex h-7 items-center gap-1 rounded-md bg-[var(--ok-soft)] px-3 text-xs font-medium text-[var(--ok)] transition-opacity hover:opacity-90 disabled:opacity-45 cursor-pointer"
              >
                <IconMerge size={12} />
                <span>{merging ? "合入中..." : "合入主分支"}</span>
              </button>
            )
          )}
          {!docMode && !fileMode && !previewMode && (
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
      <InspectorTabs tab="changes" />

      {docMode ? (
        <div className="flex-1 overflow-y-auto bg-[var(--bg)] px-6 py-6">
          <div className="mx-auto w-full max-w-3xl space-y-5">
            <Suspense fallback={<div className="text-ui text-[var(--muted)]">正在加载协作文档...</div>}>
              <CollabDocInspector docs={collabDocs} content={inspectorContent} />
            </Suspense>
          </div>
        </div>
      ) : previewMode ? (
        <SandboxPreviewPane key={`${inspectorContent.lang}:${inspectorContent.title}`} title={inspectorContent.title} lang={inspectorContent.lang} code={inspectorContent.code} />
      ) : fileMode ? (
        <FilePreviewPane key={inspectorContent.path} />
      ) : (
        <>
          {mergeFeedback && (
            <div className="border-b border-[var(--border)] bg-[var(--panel-alt)] px-3 py-2 text-xs whitespace-pre-wrap">
              {mergeFeedback}
            </div>
          )}

          {state.changes.length > 0 && (
            <div className="flex h-8 items-center gap-2 border-b border-[var(--border)] bg-[var(--panel)]/60 px-3 font-mono text-2xs tabular-nums text-[var(--muted)]">
              <span>{state.changes.length} 文件</span>
              <span className="text-[var(--ok)]">+{changeAdditions}</span>
              <span className="text-[var(--err)]">-{changeDeletions}</span>
              <span className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--err-soft)]">
                <span className="block h-full rounded-full bg-[var(--ok)]" style={{ width: `${Math.round(changeAdditions / changeTotal * 100)}%` }} />
              </span>
            </div>
          )}

          <div className="max-h-48 overflow-y-auto border-b border-[var(--border)] p-2 space-y-1">
            {thread?.workspace_mode === "none" ? (
              <div className="p-4 text-center text-xs text-[var(--muted)]">当前为自由对话模式，未绑定工作目录。</div>
            ) : thread?.is_git === false ? (
              <div className="p-4 text-center text-xs text-[var(--muted)]">当前目录未初始化 Git，暂不统计代码变更。</div>
            ) : state.changes.length === 0 ? (
              <MascotEmpty name="scene-coffee" size={64} title="工作区干净，暂无未提交改动" className="p-4 text-xs text-[var(--muted)]" />
            ) : (
              state.changes.map((file) => {
                const active = state.selectedFile === file.path;
                const slash = file.path.lastIndexOf("/");
                const dirPart = slash >= 0 ? file.path.slice(0, slash + 1) : "";
                const basePart = slash >= 0 ? file.path.slice(slash + 1) : file.path;
                const badgeColor = file.status === "A" || file.status === "U"
                  ? "text-[var(--ok)]"
                  : file.status === "D"
                    ? "text-[var(--err)]"
                    : "text-[var(--muted)]";
                return (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => void store.selectFile(file.path)}
                    className={`flex h-8 w-full items-center justify-between gap-2 rounded-lg px-3 text-left font-mono text-xs transition-colors cursor-pointer ${active ? "surface-selected font-medium" : "text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span className={`w-3 shrink-0 font-mono text-2xs font-semibold ${badgeColor}`}>{file.status}</span>
                      <span className="truncate">
                        {dirPart && <span className="text-[var(--muted)]">{dirPart}</span>}
                        <span className={active ? "font-medium" : ""}>{basePart}</span>
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-2xs tabular-nums">
                      {file.additions > 0 && <span className="text-[var(--ok)] mr-1">+{file.additions}</span>}
                      {file.deletions > 0 && <span className="text-[var(--err)]">-{file.deletions}</span>}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          <div className="flex-1 overflow-auto bg-[var(--bg)]">
            {state.diffText ? (
              <GutterDiffView
                text={state.diffText}
                onQuoteLine={(file, line, code) => {
                  dispatchComposerCommand({ type: "quote", quote: code, file, line });
                  pushToast(`已引用 ${file}:${line}`, "info");
                }}
                onAskFile={(file) => {
                  dispatchComposerCommand({ type: "insert", text: `请检查 \`${file}\` 的当前变更：`, files: [file] });
                  pushToast(`已带入 ${file} 至输入框`, "info");
                }}
              />
            ) : (
              <div className="flex flex-col items-center gap-2 p-6 text-center text-xs text-[var(--muted)]">
                <IconDiff size={20} />
                <span>{state.selectedFile && isPreviewableImagePath(state.selectedFile) ? "图片变更无法以文本 Diff 预览" : "选择上方文件查看代码 Diff"}</span>
                {state.selectedFile && isPreviewableImagePath(state.selectedFile) ? <button type="button" onClick={() => void store.openFilePreview(state.selectedFile!)} className="h-7 rounded-md border border-[var(--border)] px-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer">预览图片</button> : null}
              </div>
            )}
          </div>
        </>
      )}
    </>,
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

function renderPreviewLine(line: string, path: string): ReactNode {
  const lang = path.split(".").pop() ?? "";
  return tokenizeCode(line, lang).map((token, index) => token.kind
    ? <span key={index} style={{ color: PREVIEW_TOKEN_COLOR[token.kind], ...(token.kind === "com" ? { fontStyle: "italic" } : {}) }}>{token.text}</span>
    : token.text);
}

function FilePreviewPane() {
  const state = useWorkbench();
  const preview = state.filePreview;
  const content = state.inspector.content;
  const [zoom, setZoom] = useState(1);
  const [svgSource, setSvgSource] = useState(false);
  const [imageError, setImageError] = useState(false);
  const shikiLines = useShikiLines(preview?.content ?? "", preview?.path.split(".").pop() ?? "", !preview?.content);
  useEffect(() => {
    if (content.kind === "file" && preview?.path !== content.path && !preview?.loading) {
      void store.openFilePreview(content.path, content.line);
    }
  }, [content, preview]);
  const targetLine = preview?.line;
  const lines = preview?.content.split("\n") ?? [];
  useEffect(() => {
    if (!targetLine) return;
    document.getElementById(`preview-line-${targetLine}`)?.scrollIntoView({ block: "center" });
  }, [targetLine, preview?.content]);
  if (!preview || preview.loading) return <div className="flex flex-1 items-center justify-center text-xs text-[var(--muted)]">正在加载文件预览...</div>;
  if (preview.error && preview.kind !== "svg") return <div className="flex flex-1 items-center justify-center px-6 text-center text-xs text-[var(--err)]">{preview.error}</div>;
  if ((preview.kind === "image" || preview.kind === "svg") && preview.imageUrl && (!svgSource || preview.kind === "image")) {
    const btn = "flex h-6 items-center rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer";
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
        <div className="flex h-9 items-center justify-end gap-1 border-b border-[var(--border)] px-3">
          {preview.kind === "svg" ? <button type="button" onClick={() => setSvgSource(false)} className={`${btn} bg-[var(--panel-alt)] text-[var(--text)]`}>预览</button> : null}
          {preview.kind === "svg" ? <button type="button" onClick={() => setSvgSource(true)} className={btn}>源码</button> : null}
          <button type="button" onClick={() => setZoom((v) => Math.max(0.5, v - 0.1))} className={btn}>-</button>
          <span className="w-10 text-center font-mono text-2xs tabular-nums text-[var(--muted)]">{Math.round(zoom * 100)}%</span>
          <button type="button" onClick={() => setZoom((v) => Math.min(2, v + 0.1))} className={btn}>+</button>
          <a href={preview.imageUrl} download className={btn}>下载</a>
        </div>
        <div className="flex flex-1 items-center justify-center overflow-auto p-4">
          {imageError ? (
            <div className="flex items-center gap-2 text-xs text-[var(--muted)]"><IconImageOff size={16} />图片加载失败</div>
          ) : (
            <img src={preview.imageUrl} alt={preview.path} onError={() => setImageError(true)} style={{ transform: `scale(${zoom})` }} className="max-h-full max-w-full object-contain transition-transform" />
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
      <div className="flex h-9 items-center justify-between gap-2 border-b border-[var(--border)] px-3">
        <span className="text-xs text-[var(--muted)]">点击行号引用代码提问</span>
        <span className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => {
              dispatchComposerCommand({ type: "insert", text: `关于 \`${preview.path}\`：`, files: [preview.path] });
              pushToast(`已引用 ${preview.path}`, "info");
            }}
            className="flex h-6 items-center gap-1 rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconMention size={12} />
            <span>引用提问</span>
          </button>
          {preview.kind === "svg" ? <button type="button" onClick={() => setSvgSource(false)} className="h-6 rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">预览</button> : null}
          {/\.html?$/i.test(preview.path) ? <button type="button" onClick={() => store.openSandboxPreview({ title: preview.path, lang: "html", code: preview.content })} className="h-6 rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">沙盒预览</button> : null}
        </span>
      </div>
      <div className="flex-1 overflow-auto">
        {preview.truncated && <div className="border-b border-[var(--border)] bg-[var(--warn-soft)] px-3 py-2 text-xs text-[var(--warn)]">文件过大，仅预览前 256KB 内容</div>}
        <div className="font-mono text-xs leading-5">
          {lines.map((line, index) => {
            const no = index + 1;
            const active = targetLine === no;
            return (
              <div key={no} id={`preview-line-${no}`} className={`group flex ${active ? "bg-[var(--brand-soft)]" : ""}`}>
                <Tooltip content={`引用第 ${no} 行提问`}>
                  <button
                    type="button"
                    onClick={() => {
                      dispatchComposerCommand({ type: "quote", quote: line, file: preview.path, line: no });
                      pushToast(`已引用 ${preview.path}:${no}`, "info");
                    }}
                    className="w-12 shrink-0 select-none border-r border-[var(--border)] px-2 text-right text-2xs leading-5 tabular-nums text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                  >
                    {no}
                  </button>
                </Tooltip>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-all px-3 text-[var(--text-secondary)]">{line ? (shikiLines?.[index] ? renderShikiTokens(shikiLines[index]!) : renderPreviewLine(line, preview.path)) : " "}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function SandboxPreviewPane({ title, lang, code }: { title: string; lang: "html" | "svg"; code: string }) {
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

const DIFF_WRAP_KEY = "tomia.diffWrap";

export function GutterDiffView({
  text,
  onQuoteLine,
  onAskFile,
}: {
  text: string;
  onQuoteLine?: (file: string, line: number, code: string) => void;
  onAskFile?: (file: string) => void;
}) {
  const [wrap, setWrap] = useState(() => typeof localStorage !== "undefined" && localStorage.getItem(DIFF_WRAP_KEY) === "1");
  const files = parseUnifiedDiff(text);
  const highlighted = useShikiLines(files.flatMap((file) => file.rows.filter((row) => row.kind === "add" || row.kind === "del" || row.kind === "ctx").map((row) => row.content)).join("\n"), files.length === 1 ? diffLanguage(files[0]?.file ?? "") : "text");

  function toggleWrap() {
    const next = !wrap;
    setWrap(next);
    localStorage.setItem(DIFF_WRAP_KEY, next ? "1" : "0");
  }

  const headerBtn = "flex h-6 shrink-0 items-center gap-1 rounded-md px-2 font-sans text-xs font-normal transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer";
  return (
    <div className="font-mono text-xs leading-5">
      {files.map((section, fileIdx) => (
        <section key={fileIdx}>
          {section.file && (
            <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-y border-[var(--border)] bg-[var(--sidebar)] px-3 py-2 text-xs font-medium text-[var(--text-secondary)]">
              <span className="min-w-0 truncate">{section.file}</span>
              <span className="flex shrink-0 items-center gap-1">
                <button type="button" aria-pressed={wrap} onClick={toggleWrap} className={`${headerBtn} ${wrap ? "bg-[var(--panel-alt)] text-[var(--text)]" : "text-[var(--muted)]"}`}>
                  自动换行
                </button>
                {onAskFile && (
                  <button type="button" onClick={() => onAskFile(section.file)} className={`${headerBtn} text-[var(--muted)]`}>
                    <IconMention size={12} />
                    <span>引用提问</span>
                  </button>
                )}
              </span>
            </div>
          )}
          <div className={wrap ? "" : "overflow-x-auto"}>
            <div className={wrap ? "" : "w-max min-w-full"}>
              {section.rows.map((row, idx) => {
                const codeRow = row.kind === "add" || row.kind === "del" || row.kind === "ctx";
                const tokenIndex = files.slice(0, fileIdx).reduce((total, file) => total + file.rows.filter((item) => item.kind === "add" || item.kind === "del" || item.kind === "ctx").length, 0) + section.rows.slice(0, idx).filter((item) => item.kind === "add" || item.kind === "del" || item.kind === "ctx").length;
                return <GutterDiffRow key={idx} row={row} file={section.file} wrap={wrap} tokens={codeRow ? highlighted?.[tokenIndex] : undefined} onQuoteLine={onQuoteLine} />;
              })}
            </div>
          </div>
        </section>
      ))}
    </div>
  );
}

function diffLanguage(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? path;
  if (base.startsWith("Dockerfile")) return "dockerfile";
  if (base.startsWith("Makefile")) return "makefile";
  return base.includes(".") ? base.slice(base.lastIndexOf(".") + 1) : "text";
}

function GutterDiffRow({ row, file, wrap, tokens, onQuoteLine }: { row: ParsedDiffRow; file: string; wrap: boolean; tokens?: ShikiToken[]; onQuoteLine?: (file: string, line: number, code: string) => void }) {
  if (row.kind === "hunk") {
    return <div className="border-y border-[var(--border)]/60 bg-[var(--link-soft)] px-3 py-1 text-xs text-[var(--link)]">{row.content}</div>;
  }
  if (row.kind === "meta") {
    return <div className="px-3 py-1 font-sans text-xs italic text-[var(--muted)]">{row.content}</div>;
  }
  const lineCls = row.kind === "add"
    ? "bg-[var(--diff-add-bg)] text-[var(--text)] border-l-[var(--ok)]"
    : row.kind === "del"
      ? "bg-[var(--diff-del-bg)] text-[var(--text)] border-l-[var(--err)]"
      : "text-[var(--text-secondary)] border-l-transparent";
  const gutterCls = row.kind === "add"
    ? "bg-[var(--diff-add-gutter)] text-[var(--diff-add-text)]"
    : row.kind === "del"
      ? "bg-[var(--diff-del-gutter)] text-[var(--diff-del-text)]"
      : "text-[var(--muted)] opacity-55";
  const signCls = row.kind === "add" ? "text-[var(--ok)]" : row.kind === "del" ? "text-[var(--err)]" : "";
  const quoteLineNo = row.newNo ?? row.oldNo;
  const numCls = `w-10 shrink-0 px-2 text-right text-2xs leading-5 tabular-nums select-none ${gutterCls}`;
  const code = tokens ? renderShikiTokens(tokens) : row.content || " ";
  return (
    <div className={`flex border-l-2 ${lineCls}`}>
      <span className={numCls}>{row.oldNo ?? ""}</span>
      {onQuoteLine && quoteLineNo && file ? (
        <Tooltip content={`引用 ${file}:${quoteLineNo} 提问`}>
          <button
            type="button"
            onClick={() => onQuoteLine(file, quoteLineNo, row.content)}
            className={`${numCls} border-r border-[var(--border)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer`}
          >
            {row.newNo ?? ""}
          </button>
        </Tooltip>
      ) : (
        <span className={`${numCls} border-r border-[var(--border)]`}>{row.newNo ?? ""}</span>
      )}
      <span className={`w-4 shrink-0 text-center select-none ${signCls}`}>
        {row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}
      </span>
      <span className={`pr-3 ${wrap ? "min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere" : "whitespace-pre"}`}>{code}</span>
    </div>
  );
}
