import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { rpc } from "../api";
import { dispatchComposerCommand } from "../composerBridge";
import { buildConflictDiffLines, extractFileConflict, isEditorContentDirty, normalizeEditorText, type FileConflictPayload } from "../editorLanguages";
import { IconCheck, IconDiff, IconImageOff, IconMention, IconRefresh, IconUndo, IconWarning } from "../icons";
import { store, useWorkbench } from "../store";
import type { FileLineEnding } from "../storeTypes";
import { pushToast } from "../toast";
import { CodeFileEditor } from "./CodeFileEditor";
import { MOD_KEY, Tooltip } from "./Overlay";

interface WriteFileResponse {
  path: string;
  etag: string;
  mtime_ms: number;
  size: number;
  line_count: number;
  line_ending: FileLineEnding;
}

export interface FilePreviewPaneProps {
  onDirtyChange?: (dirty: boolean) => void;
  saveActionRef?: MutableRefObject<(() => Promise<boolean>) | null>;
}

export function FilePreviewPane({ onDirtyChange, saveActionRef }: FilePreviewPaneProps = {}) {
  const state = useWorkbench();
  const preview = state.filePreview;
  const content = state.inspector.content;
  const threadId = state.activeKind === "thread" ? state.activeThreadId : null;

  const [zoom, setZoom] = useState(1);
  const [svgSource, setSvgSource] = useState(false);
  const [imageError, setImageError] = useState(false);
  const [wordWrap, setWordWrap] = useState(true);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<FileConflictPayload | null>(null);
  const [showConflictDiff, setShowConflictDiff] = useState(false);
  const savedEtagRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (content.kind === "file" && preview?.path !== content.path && !preview?.loading) {
      void store.openFilePreview(content.path, content.line);
    }
  }, [content, preview]);

  const savedContent = preview?.content ?? "";
  const previewPath = preview?.path ?? "";
  const previewEtag = preview?.etag;
  const isArtifact = previewPath.startsWith("artifact:");
  const isEditable = Boolean(preview && !preview.loading && !preview.error && !isArtifact && preview.editable !== false && !preview.truncated && !preview.readonly);
  const isDirty = isEditable && isEditorContentDirty(draft, savedContent);

  useEffect(() => {
    if (previewEtag && savedEtagRef.current === previewEtag) {
      savedEtagRef.current = undefined;
      return;
    }
    setDraft(normalizeEditorText(savedContent));
    setSaveError(null);
    setConflict(null);
    setShowConflictDiff(false);
  }, [previewPath, previewEtag, savedContent]);

  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => onDirtyChange?.(false);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    if (!isDirty) return;
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [isDirty]);

  const saveFile = useCallback(async (force = false): Promise<boolean> => {
    if (!preview || !isEditable || saving) return false;
    const snapshot = draft;
    if (!force && !isEditorContentDirty(snapshot, preview.content)) return true;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await rpc<WriteFileResponse>("workspace.write_file", {
        ...(threadId ? { thread_id: threadId } : {}),
        path: preview.path,
        content: snapshot,
        ...(preview.etag ? { expected_etag: preview.etag } : {}),
        ...(force ? { force: true } : {}),
        ...(preview.lineEnding ? { line_ending: preview.lineEnding } : {}),
      });
      savedEtagRef.current = res.etag;
      setConflict(null);
      setShowConflictDiff(false);
      store.updateFilePreviewSaved(preview.path, {
        content: snapshot,
        etag: res.etag,
        mtimeMs: res.mtime_ms,
        size: res.size,
        lineEnding: res.line_ending,
      });
      void store.refreshWorkspace(threadId);
      pushToast(`已保存 ${preview.path}`, "ok");
      return true;
    } catch (error) {
      const detected = extractFileConflict(error);
      if (detected) {
        setConflict(detected);
        setSaveError(null);
        pushToast("文件已被外部修改，请先处理冲突", "warn");
        return false;
      }
      const message = error instanceof Error ? error.message : String(error);
      setSaveError(message);
      pushToast(`保存失败：${message}`, "err");
      return false;
    } finally {
      setSaving(false);
    }
  }, [preview, isEditable, saving, draft, threadId]);

  useEffect(() => {
    if (!saveActionRef) return;
    saveActionRef.current = () => saveFile(false);
    return () => { saveActionRef.current = null; };
  }, [saveActionRef, saveFile]);

  const handleRevert = useCallback(() => {
    setDraft(normalizeEditorText(savedContent));
    setSaveError(null);
    setConflict(null);
    setShowConflictDiff(false);
  }, [savedContent]);

  const handleReloadDisk = useCallback(() => {
    if (!preview) return;
    if (conflict) {
      store.updateFilePreviewSaved(preview.path, {
        content: conflict.diskContent,
        etag: conflict.diskEtag,
        mtimeMs: conflict.diskMtimeMs,
        size: conflict.diskContent.length,
        lineEnding: conflict.diskLineEnding,
      });
      setDraft(normalizeEditorText(conflict.diskContent));
      setConflict(null);
      setShowConflictDiff(false);
      setSaveError(null);
      pushToast("已重新加载磁盘最新版本", "info");
      return;
    }
    void store.openFilePreview(preview.path, preview.line);
  }, [preview, conflict]);

  const handleQuoteLine = useCallback((lineNo: number, lineText: string) => {
    if (!preview) return;
    dispatchComposerCommand({ type: "quote", quote: lineText, file: preview.path, line: lineNo });
    pushToast(`已引用 ${preview.path}:${lineNo}`, "info");
  }, [preview]);

  const conflictRows = useMemo(() => {
    if (!conflict || !showConflictDiff) return [];
    return buildConflictDiffLines(conflict.diskContent, draft);
  }, [conflict, showConflictDiff, draft]);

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

  const toolBtn = "flex h-6 items-center gap-1 rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer";

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] px-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {isEditable ? (
            isDirty ? (
              <span className="flex items-center gap-1.5 text-xs font-medium text-[var(--warn)]">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--warn)]" />
                <span>{saving ? "保存中..." : "未保存"}</span>
              </span>
            ) : (
              <span className="text-xs text-[var(--muted)]">点击行号引用 · {MOD_KEY}F 搜索</span>
            )
          ) : (
            <span className="rounded bg-[var(--panel-alt)] px-1.5 py-0.5 text-2xs text-[var(--muted)]">只读</span>
          )}
          {preview.lineEnding && preview.lineEnding !== "none" && (
            <span className="hidden font-mono text-2xs text-[var(--muted)] sm:inline">{preview.lineEnding.toUpperCase()}</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {isEditable && isDirty && (
            <Tooltip content="放弃未保存的修改">
              <button type="button" onClick={handleRevert} disabled={saving} className={toolBtn}>
                <IconUndo size={12} />
                <span>还原</span>
              </button>
            </Tooltip>
          )}
          {isEditable && (
            <Tooltip content="保存文件" shortcut={`${MOD_KEY}S`}>
              <button
                type="button"
                onClick={() => void saveFile(false)}
                disabled={!isDirty || saving}
                className={`flex h-6 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors ${isDirty && !saving ? "bg-[var(--brand)] text-[var(--on-solid)] hover:opacity-90 cursor-pointer" : "text-[var(--muted)] opacity-50 cursor-default"}`}
              >
                <IconCheck size={12} />
                <span>{saving ? "保存中" : "保存"}</span>
              </button>
            </Tooltip>
          )}
          <Tooltip content={wordWrap ? "关闭自动换行" : "开启自动换行"}>
            <button
              type="button"
              onClick={() => setWordWrap((v) => !v)}
              className={`${toolBtn} ${wordWrap ? "bg-[var(--panel-alt)] text-[var(--text)]" : ""}`}
            >
              <span>换行</span>
            </button>
          </Tooltip>
          <button
            type="button"
            onClick={() => {
              dispatchComposerCommand({ type: "insert", text: `关于 \`${preview.path}\`：`, files: [preview.path] });
              pushToast(`已引用 ${preview.path}`, "info");
            }}
            className={toolBtn}
          >
            <IconMention size={12} />
            <span>引用</span>
          </button>
          {preview.kind === "svg" && (
            <button type="button" onClick={() => setSvgSource(false)} className={toolBtn}>预览</button>
          )}
          {(/\.html?$/i.test(preview.path) || /\.svg$/i.test(preview.path)) && (
            <button
              type="button"
              onClick={() => store.openSandboxPreview({ title: preview.path, lang: /\.svg$/i.test(preview.path) ? "svg" : "html", code: draft })}
              className={toolBtn}
            >
              沙盒
            </button>
          )}
        </div>
      </div>

      {preview.truncated && (
        <div className="border-b border-[var(--border)] bg-[var(--warn-soft)] px-3 py-1.5 text-xs text-[var(--warn)]">
          文件超过 1MB 编辑上限，仅只读预览前 256KB 内容
        </div>
      )}
      {!preview.truncated && preview.readonly && !isArtifact && (
        <div className="border-b border-[var(--border)] bg-[var(--panel-alt)] px-3 py-1.5 text-xs text-[var(--muted)]">
          当前文件为只读或受保护路径，仅支持预览
        </div>
      )}
      {saveError && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--err-soft)] px-3 py-1.5 text-xs text-[var(--err)]">
          <span className="min-w-0 truncate">保存失败：{saveError}</span>
          <button type="button" onClick={() => setSaveError(null)} className="shrink-0 underline cursor-pointer">关闭</button>
        </div>
      )}
      {conflict && (
        <div className="border-b border-[var(--border)] bg-[var(--warn-soft)] px-3 py-2 text-xs text-[var(--warn)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 font-medium">
              <IconWarning size={14} />
              <span>磁盘上的文件已被外部或 Agent 修改，已阻止覆盖</span>
            </span>
            <span className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={() => setShowConflictDiff((v) => !v)}
                className="flex h-6 items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 text-xs text-[var(--text)] hover:bg-[var(--hover)] cursor-pointer"
              >
                <IconDiff size={12} />
                <span>{showConflictDiff ? "收起差异" : "查看差异"}</span>
              </button>
              <button
                type="button"
                onClick={handleReloadDisk}
                className="flex h-6 items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 text-xs text-[var(--text)] hover:bg-[var(--hover)] cursor-pointer"
              >
                <IconRefresh size={12} />
                <span>加载磁盘版</span>
              </button>
              <button
                type="button"
                onClick={() => void saveFile(true)}
                disabled={saving}
                className="flex h-6 items-center gap-1 rounded-md bg-[var(--err)] px-2 text-xs font-medium text-[var(--on-solid)] hover:opacity-90 cursor-pointer"
              >
                <span>强制覆盖</span>
              </button>
            </span>
          </div>
          {showConflictDiff && (
            <div className="mt-2 max-h-48 overflow-auto rounded-md border border-[var(--border)] bg-[var(--bg)] font-mono text-2xs leading-5">
              <div className="border-b border-[var(--border)] bg-[var(--sidebar)] px-2 py-0.5 text-[var(--muted)]">
                - 磁盘最新版本 / + 当前编辑器内容
              </div>
              {conflictRows.map((row, idx) => (
                <div
                  key={idx}
                  className={`whitespace-pre-wrap break-all px-2 ${
                    row.kind === "del"
                      ? "bg-[var(--diff-del-bg)] text-[var(--diff-del-text)]"
                      : row.kind === "add"
                        ? "bg-[var(--diff-add-bg)] text-[var(--diff-add-text)]"
                        : "text-[var(--text-secondary)]"
                  }`}
                >
                  <span className="mr-2 inline-block w-3 select-none opacity-70">{row.kind === "del" ? "-" : row.kind === "add" ? "+" : " "}</span>
                  {row.text || " "}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <CodeFileEditor
        path={preview.path}
        value={draft}
        readOnly={!isEditable}
        wordWrap={wordWrap}
        targetLine={preview.line}
        onChange={setDraft}
        onSave={() => { void saveFile(false); }}
        onQuoteLine={handleQuoteLine}
      />
    </div>
  );
}
