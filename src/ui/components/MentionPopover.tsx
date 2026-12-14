import { useState, type RefObject } from "react";
import type { ContextAttachment, GitContextSource, ImageAttachment } from "../../types";
import { artifactRawUrl } from "../api";
import { IconBranch, IconCheck, IconClose, IconCopy, IconFile, IconGlobe } from "../icons";
import { formatSnippetMeta, type PastedSnippet } from "../pasteUtils";
import { Dialog, Popover, Tooltip } from "./Overlay";

export interface ComposerDraftImage {
  localId: string;
  previewUrl: string;
  uploading: boolean;
  attachment?: ImageAttachment;
}

export function ComposerAttachmentsStrip({
  hasThread,
  attachedFiles,
  contextAttachments,
  pastedSnippets = [],
  images,
  onPreviewFile,
  onRemoveFile,
  onPreviewAttachment,
  onRemoveAttachment,
  onPreviewSnippet,
  onRemoveSnippet,
  onRemoveImage,
}: {
  hasThread: boolean;
  attachedFiles: string[];
  contextAttachments: ContextAttachment[];
  pastedSnippets?: PastedSnippet[];
  images: ComposerDraftImage[];
  onPreviewFile: (file: string) => void;
  onRemoveFile: (file: string) => void;
  onPreviewAttachment: (attachment: ContextAttachment) => void;
  onRemoveAttachment: (uri: string) => void;
  onPreviewSnippet?: (snippet: PastedSnippet) => void;
  onRemoveSnippet?: (id: string) => void;
  onRemoveImage: (localId: string) => void;
}) {
  if (images.length === 0 && attachedFiles.length === 0 && contextAttachments.length === 0 && pastedSnippets.length === 0) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      {pastedSnippets.map((snippet) => (
        <span key={snippet.id} className="flex h-7 max-w-72 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--panel-alt)] px-2 text-xs">
          <IconFile size={12} className="shrink-0 text-[var(--muted)]" />
          <Tooltip content={snippet.preview ? `点击查看或展开：${snippet.preview}` : "点击查看或展开粘贴内容"}>
            <button
              type="button"
              onClick={() => onPreviewSnippet?.(snippet)}
              className="flex min-w-0 items-center gap-1.5 truncate transition-colors hover:text-[var(--accent)] cursor-pointer"
            >
              <span className="truncate font-medium text-[var(--text)]">{snippet.label}</span>
              <span className="shrink-0 font-mono text-2xs tabular-nums text-[var(--muted)]">{formatSnippetMeta(snippet.lineCount, snippet.charCount)}</span>
            </button>
          </Tooltip>
          <button
            type="button"
            aria-label={`移除${snippet.label}`}
            onClick={() => onRemoveSnippet?.(snippet.id)}
            className="shrink-0 rounded-md p-0.5 text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconClose size={12} />
          </button>
        </span>
      ))}
      {attachedFiles.map((file) => (
        <span key={file} className="flex h-7 max-w-56 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-xs">
          <IconFile size={12} className="shrink-0 text-[var(--muted)]" />
          {hasThread ? (
            <Tooltip content="在右侧预览文件">
              <button
                type="button"
                onClick={() => onPreviewFile(file)}
                className="truncate font-mono transition-colors hover:text-[var(--accent)] hover:underline cursor-pointer"
              >
                {file}
              </button>
            </Tooltip>
          ) : (
            <span className="truncate font-mono">{file}</span>
          )}
          <button
            type="button"
            aria-label={`移除文件 ${file}`}
            onClick={() => onRemoveFile(file)}
            className="shrink-0 rounded-md p-0.5 text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconClose size={12} />
          </button>
        </span>
      ))}
      {contextAttachments.map((attachment) => (
        <span key={attachment.uri} className="flex h-7 max-w-56 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-xs">
          {attachment.kind === "git" ? <IconBranch size={12} className="shrink-0 text-[var(--muted)]" /> : attachment.kind === "url" ? <IconGlobe size={12} className="shrink-0 text-[var(--muted)]" /> : <IconFile size={12} className="shrink-0 text-[var(--muted)]" />}
          <Tooltip content="在右侧预览附件内容">
            <button
              type="button"
              onClick={() => onPreviewAttachment(attachment)}
              className="truncate font-mono transition-colors hover:text-[var(--accent)] hover:underline cursor-pointer"
            >
              {attachment.name}
            </button>
          </Tooltip>
          <span className="shrink-0 text-2xs font-mono tabular-nums text-[var(--muted)]">{attachment.size > 1024 ? `${Math.round(attachment.size / 1024)}K` : `${attachment.size}B`}</span>
          <button
            type="button"
            aria-label={`移除附件 ${attachment.name}`}
            onClick={() => onRemoveAttachment(attachment.uri)}
            className="shrink-0 rounded-md p-0.5 text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconClose size={12} />
          </button>
        </span>
      ))}
      {images.map((img) => (
        <div key={img.localId} className="group relative h-14 w-14 overflow-hidden rounded-lg border border-[var(--border)]">
          <img
            src={img.attachment ? artifactRawUrl(img.attachment.uri) : img.previewUrl}
            alt="attachment"
            className={`h-full w-full object-cover ${img.uploading ? "opacity-40" : ""}`}
          />
          <button
            type="button"
            aria-label="移除图片"
            onClick={() => onRemoveImage(img.localId)}
            className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-full bg-black/70 text-white transition-opacity hover:opacity-80 cursor-pointer"
          >
            <IconClose size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function MentionPopover({
  open,
  anchorRef,
  tab,
  query,
  files,
  gitSources,
  activeIndex,
  urlInput,
  urlFetching,
  onClose,
  onTabChange,
  onHoverIndex,
  onSelectFile,
  onSelectGit,
  onUrlChange,
  onGrabUrl,
}: {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  tab: "file" | "git" | "url";
  query: string | null;
  files: string[];
  gitSources: GitContextSource[];
  activeIndex: number;
  urlInput: string;
  urlFetching: boolean;
  onClose: () => void;
  onTabChange: (tab: "file" | "git" | "url") => void;
  onHoverIndex: (index: number) => void;
  onSelectFile: (file: string) => void;
  onSelectGit: (source: GitContextSource) => void;
  onUrlChange: (value: string) => void;
  onGrabUrl: () => void;
}) {
  const rowCls = (active: boolean) => `flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left transition-colors cursor-pointer ${active ? "surface-selected font-medium" : "text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`;
  return (
    <Popover open={open} onClose={onClose} anchorRef={anchorRef} side="top" matchWidth autoFocus={false} className="max-h-56 overflow-y-auto p-1">
      <div className="flex items-center gap-1 px-1.5 pb-1 pt-1">
        {(["file", "git", "url"] as const).map((item) => (
          <button
            key={item}
            type="button"
            tabIndex={-1}
            onMouseDown={(e) => { e.preventDefault(); onTabChange(item); }}
            className={`flex h-6 items-center rounded-md px-2 text-xs transition-colors cursor-pointer ${tab === item ? "bg-[var(--panel-alt)] font-medium text-[var(--text)]" : "text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
          >
            {item === "file" ? "文件" : item === "git" ? "Git" : "网页"}
          </button>
        ))}
        <span className="min-w-0 flex-1 truncate text-right text-2xs font-mono tabular-nums text-[var(--muted)]">
          {tab === "file" ? "↑↓ 切换 · Enter/Tab 选中" : tab === "git" ? "↑↓ 切换 · @git 快速切换" : "@http… 快速切换"}
        </span>
      </div>
      {tab === "file" && (
        <>
          {files.length === 0 && (
            <div className="px-2.5 py-2 text-ui text-[var(--muted)]">
              {query ? `未找到匹配“${query}”的文件` : "工作区内未找到可引用文件"}
            </div>
          )}
          {files.map((file, idx) => (
            <button
              key={file}
              type="button"
              tabIndex={-1}
              ref={idx === activeIndex ? (node) => node?.scrollIntoView({ block: "nearest" }) : undefined}
              onMouseEnter={() => onHoverIndex(idx)}
              onMouseDown={(e) => { e.preventDefault(); onSelectFile(file); }}
              className={`${rowCls(idx === activeIndex)} font-mono text-ui`}
            >
              <IconFile size={14} className="shrink-0 text-[var(--muted)]" />
              <span className="truncate">{file}</span>
            </button>
          ))}
        </>
      )}
      {tab === "git" && (
        <>
          {gitSources.length === 0 && <div className="px-2.5 py-2 text-ui text-[var(--muted)]">当前目录不是 Git 仓库或暂无提交</div>}
          {gitSources.map((source, idx) => (
            <button
              key={source.id}
              type="button"
              tabIndex={-1}
              ref={idx === activeIndex ? (node) => node?.scrollIntoView({ block: "nearest" }) : undefined}
              onMouseEnter={() => onHoverIndex(idx)}
              onMouseDown={(e) => { e.preventDefault(); onSelectGit(source); }}
              className={`${rowCls(idx === activeIndex)} text-ui`}
            >
              <IconBranch size={14} className="shrink-0 text-[var(--muted)]" />
              <span className="min-w-0 flex-1 truncate">{source.label}</span>
              <span className="shrink-0 font-mono text-2xs tabular-nums text-[var(--muted)]">{source.detail}</span>
            </button>
          ))}
        </>
      )}
      {tab === "url" && (
        <div className="flex items-center gap-1.5 px-2 py-1.5">
          <input
            value={urlInput}
            onChange={(e) => onUrlChange(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onGrabUrl(); } }}
            placeholder="https://example.com/docs"
            className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2.5 font-mono text-xs text-[var(--text)] focus:border-[var(--accent)] focus:outline-none"
          />
          <button
            type="button"
            tabIndex={-1}
            disabled={urlFetching || !urlInput.trim()}
            onMouseDown={(e) => { e.preventDefault(); onGrabUrl(); }}
            className="flex h-8 shrink-0 items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 disabled:opacity-40 cursor-pointer"
          >
            <IconGlobe size={12} />
            {urlFetching ? "抓取中…" : "抓取并附带"}
          </button>
        </div>
      )}
    </Popover>
  );
}

export function PromptSuggestionOverlay({
  suggestion,
  onAccept,
}: {
  suggestion: string | undefined;
  onAccept: () => void;
}) {
  if (!suggestion) return null;
  return (
    <div className="pointer-events-none absolute inset-0 flex items-start justify-between gap-2 text-sm leading-6">
      <span className="min-w-0 flex-1 truncate text-[var(--muted)]/85">{suggestion}</span>
      <button
        type="button"
        tabIndex={-1}
        onMouseDown={(e) => { e.preventDefault(); onAccept(); }}
        className="pointer-events-auto mt-0.5 inline-flex h-5 shrink-0 items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-1.5 font-mono text-2xs text-[var(--muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text)] cursor-pointer"
      >
        <span>Tab</span>
        <span className="font-sans">采纳</span>
      </button>
    </div>
  );
}

export function PastedSnippetDialog({
  snippet,
  onClose,
  onExpandToInput,
  onRemove,
}: {
  snippet: PastedSnippet | null;
  onClose: () => void;
  onExpandToInput?: (snippet: PastedSnippet) => void;
  onRemove?: (id: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <Dialog open={Boolean(snippet)} onClose={onClose} label={snippet?.label ?? "粘贴内容预览"} size="lg" overlayClassName="bg-black/45 backdrop-blur-xs">
      {snippet && (
        <div className="flex max-h-[80vh] w-full flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--panel)]" style={{ boxShadow: "var(--shadow-popover)" }}>
          <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] px-4">
            <div className="flex min-w-0 items-center gap-2">
              <IconFile size={14} className="shrink-0 text-[var(--muted)]" />
              <span className="truncate text-ui font-semibold text-[var(--text)]">{snippet.label}</span>
              <span className="shrink-0 rounded-md bg-[var(--panel-alt)] px-1.5 py-0.5 font-mono text-2xs tabular-nums text-[var(--muted)]">
                {formatSnippetMeta(snippet.lineCount, snippet.charCount)}
              </span>
            </div>
            <button type="button" aria-label="关闭" onClick={onClose} className="rounded-md p-1 text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">
              <IconClose size={16} />
            </button>
          </div>
          <pre className="min-h-0 flex-1 overflow-auto bg-[var(--code-bg)] p-4 font-mono text-xs leading-5 text-[var(--text-secondary)] whitespace-pre-wrap break-words">{snippet.text}</pre>
          <div className="flex items-center justify-between gap-2 border-t border-[var(--border)] bg-[var(--sidebar)] px-4 py-2.5">
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(snippet.text).then(() => {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1200);
                });
              }}
              className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              {copied ? <IconCheck size={12} className="text-[var(--ok)]" /> : <IconCopy size={12} />}
              <span>{copied ? "已复制" : "复制内容"}</span>
            </button>
            <div className="flex items-center gap-2">
              {onRemove && (
                <button
                  type="button"
                  onClick={() => { onRemove(snippet.id); onClose(); }}
                  className="h-8 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--err)] transition-colors hover:bg-[var(--err-soft)] cursor-pointer"
                >
                  移除片段
                </button>
              )}
              {onExpandToInput && (
                <button
                  type="button"
                  onClick={() => { onExpandToInput(snippet); onClose(); }}
                  className="h-8 rounded-lg bg-[var(--brand)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"
                >
                  展开到输入框
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </Dialog>
  );
}
