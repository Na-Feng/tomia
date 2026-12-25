import { lazy, memo, Suspense, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { IconCheck, IconCopy, IconDiff, IconDone, IconExpand, IconFile, IconImage, IconImageOff, IconInfo, IconTerminal, IconWarning } from "../icons";
import { countIndexedHeadings, isAsciiDiagram, parseMarkdownBlocks, parseWorkspaceFileRef, sanitizeMarkdownImageSrc, splitStreamingMarkdown, type CalloutVariant, type MarkdownBlock, type MarkdownListItem, type TableAlign } from "../markdown";
import { classifyCodeCategory, computeInlineDiff, formatCodeLangLabel, stripShellPrompts, tokenizeCode, type CodeTokenKind } from "../codeHighlight";
import { useNearViewport, useShikiLines, type ShikiToken } from "../shikiHighlight";
import { useSmoothStreamText } from "../smoothStream";
import { Tooltip } from "./Overlay";

export type OpenWorkspaceFile = (path: string, line?: number) => void;
export type PreviewImageHandler = (url: string, alt?: string) => void;
export type OpenSandboxHandler = (payload: { title: string; lang: "html" | "svg"; code: string }) => void;

const LazyMermaidBlock = lazy(() => import("./MermaidBlock").then((m) => ({ default: m.MermaidBlock })));
const LazyMathBlock = lazy(() => import("./MathView").then((m) => ({ default: m.MathBlock })));
const LazyInlineMath = lazy(() => import("./MathView").then((m) => ({ default: m.InlineMath })));

const frozenBlockCache = new Map<string, MarkdownBlock[]>();

function getCachedBlocks(chunk: string): MarkdownBlock[] {
  const hit = frozenBlockCache.get(chunk);
  if (hit) return hit;
  const blocks = parseMarkdownBlocks(chunk);
  if (frozenBlockCache.size >= 500) frozenBlockCache.delete(frozenBlockCache.keys().next().value!);
  frozenBlockCache.set(chunk, blocks);
  return blocks;
}

const loadedImageUrls = new Set<string>();

function markImageLoaded(url: string): void {
  if (loadedImageUrls.size >= 200) loadedImageUrls.delete(loadedImageUrls.values().next().value!);
  loadedImageUrls.add(url);
}

interface RenderOptions {
  onOpenFile?: OpenWorkspaceFile;
  onPreviewImage?: PreviewImageHandler;
  onOpenSandbox?: OpenSandboxHandler;
  threadId?: string;
  autoCollapseCode?: boolean;
}

const alignClass: Record<TableAlign, string> = { left: "text-left", center: "text-center", right: "text-right" };

const MemoizedTableRow = memo(
  function TableRow({ row, colCount, aligns, options }: { row: string[]; colCount: number; aligns?: TableAlign[]; options: RenderOptions }) {
    const cells = Array.from({ length: Math.max(colCount, row.length) }, (_, idx) => row[idx] ?? "");
    return (
      <tr className="border-b last:border-b-0 border-[var(--border)] even:bg-[var(--panel-alt)]/30 transition-colors hover:bg-[var(--hover)]">
        {cells.map((cell, cIdx) => (
          <td key={cIdx} className={`px-3 py-2 align-top break-words ${alignClass[aligns?.[cIdx] ?? "left"]}`}>{renderInline(cell, options)}</td>
        ))}
      </tr>
    );
  },
  (prev, next) =>
    prev.colCount === next.colCount &&
    prev.options === next.options &&
    prev.aligns === next.aligns &&
    prev.row.length === next.row.length &&
    prev.row.every((cell, idx) => cell === next.row[idx]),
);

function renderMarkdownBlocks(blocks: MarkdownBlock[], streaming: boolean, anchorPrefix: string | undefined, headingOffset: number, options: RenderOptions): ReactNode {
  let hIdx = headingOffset;
  return blocks.map((block, idx) => {
    const isLast = idx === blocks.length - 1;
    const cursor = streaming && isLast ? <span className="streaming-caret" /> : null;
    if (block.kind === "code") {
      if (block.lang.toLowerCase() === "mermaid") {
        return <Suspense key={idx} fallback={<div className="rounded-xl border border-[var(--border)] bg-[var(--sidebar)] p-4 text-xs text-[var(--muted)]">正在加载 Mermaid…</div>}><LazyMermaidBlock code={block.code} streaming={Boolean(streaming || block.streaming)} /></Suspense>;
      }
      return <CodeBlock key={idx} lang={block.lang} code={block.code} filename={block.filename} isStreaming={streaming || Boolean(block.streaming)} autoCollapse={options.autoCollapseCode !== false} onOpenSandbox={options.onOpenSandbox} onOpenFile={options.onOpenFile} />;
    }
    if (block.kind === "hr") return <hr key={idx} className="my-6 border-0 border-t border-[var(--border)]" />;
    if (block.kind === "heading") {
      const sizes = [
        "text-xl font-semibold tracking-tight mt-6 first:mt-0 pb-2 border-b border-[var(--border)] text-[var(--text)]",
        "text-lg font-semibold tracking-tight mt-6 first:mt-0 pb-2 border-b border-[var(--border)]/70 text-[var(--text)]",
        "text-base font-semibold tracking-tight mt-5 first:mt-0 text-[var(--text)]",
        "text-sm font-semibold mt-4 first:mt-0 text-[var(--text)]",
        "text-ui font-medium mt-3 first:mt-0 text-[var(--text-secondary)]",
        "text-xs font-medium mt-2 first:mt-0 text-[var(--muted)]",
      ];
      const indexed = block.level <= 3;
      const anchorId = indexed && anchorPrefix ? `${anchorPrefix}-h-${hIdx}` : undefined;
      if (indexed) hIdx++;
      return (
        <div key={idx} id={anchorId} className={`${sizes[Math.min(block.level - 1, 5)]} scroll-mt-12`}>
          {renderInline(block.text, options)}
          {streaming && isLast && !block.text ? "\u200B" : null}
          {cursor}
        </div>
      );
    }
    if (block.kind === "ul" || block.kind === "ol") return renderList(block.kind, block.items, options, idx);
    if (block.kind === "quote") {
      return (
        <blockquote key={idx} className="rounded-r-xl border-l-2 border-[var(--border-strong)] bg-[var(--panel-alt)]/55 py-3 pl-4 pr-3 text-[var(--text-secondary)] space-y-2">
          {block.blocks?.length ? renderMarkdownBlocks(block.blocks, false, undefined, 0, options) : block.lines.map((line, i) => <div key={i}>{renderInline(line, options)}</div>)}
        </blockquote>
      );
    }
    if (block.kind === "callout") return <CalloutBlock key={idx} variant={block.variant} lines={block.lines} blocks={block.blocks} options={options} />;
    if (block.kind === "table") {
      const fixedTable = block.headers.length >= 4;
      return (
        <div key={idx} className="w-full overflow-x-auto contain-content rounded-xl border border-[var(--border)] bg-[var(--panel)] surface-card">
          <table
            style={fixedTable && block.headers.length >= 4 ? { minWidth: `${block.headers.length * 120}px` } : undefined}
            className={`w-full border-collapse text-left text-ui ${fixedTable ? "table-fixed" : ""}`}
          >
            <thead className="bg-[var(--panel-alt)]/80 text-xs text-[var(--muted)]">
              <tr>
                {block.headers.map((h, i) => <th key={i} className={`border-b border-[var(--border)] px-3 py-2 font-medium break-words ${fixedTable ? "min-w-[120px]" : ""} ${alignClass[block.aligns?.[i] ?? "left"]}`}>{renderInline(h, options)}</th>)}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rIdx) => <MemoizedTableRow key={rIdx} row={row} colCount={block.headers.length} aligns={block.aligns} options={options} />)}
            </tbody>
          </table>
        </div>
      );
    }
    if (block.kind === "math") {
      return <Suspense key={idx} fallback={<div className="py-2 text-center text-xs text-[var(--muted)]">正在渲染公式…</div>}><LazyMathBlock tex={block.tex} /></Suspense>;
    }
    if (block.kind === "image_loading") return <ImageLoading key={idx} alt={block.alt} />;
    if (block.kind === "image") return <MarkdownImage key={idx} src={block.src} alt={block.alt} threadId={options.threadId} onPreviewImage={options.onPreviewImage} />;
    return (
      <p key={idx} className="whitespace-pre-wrap text-[var(--text)]">
        {renderInline(block.text, options)}
        {cursor}
      </p>
    );
  });
}

const MemoizedMarkdownChunk = memo(function MarkdownChunk({
  chunk,
  streaming,
  anchorPrefix,
  headingOffset,
  options,
}: {
  chunk: string;
  streaming?: boolean;
  anchorPrefix?: string;
  headingOffset: number;
  options: RenderOptions;
}) {
  const blocks = streaming ? parseMarkdownBlocks(chunk) : getCachedBlocks(chunk);
  return <>{renderMarkdownBlocks(blocks, Boolean(streaming), anchorPrefix, headingOffset, options)}</>;
});

export const MarkdownView = memo(function MarkdownView({ text, streaming, anchorPrefix, autoCollapseCode = true, onOpenFile, onPreviewImage, onOpenSandbox, threadId }: {
  text: string;
  streaming?: boolean;
  anchorPrefix?: string;
  autoCollapseCode?: boolean;
  onOpenFile?: OpenWorkspaceFile;
  onPreviewImage?: PreviewImageHandler;
  onOpenSandbox?: OpenSandboxHandler;
  threadId?: string;
}) {
  const options = useMemo<RenderOptions>(() => ({ onOpenFile, onPreviewImage, onOpenSandbox, threadId, autoCollapseCode }), [onOpenFile, onPreviewImage, onOpenSandbox, threadId, autoCollapseCode]);
  const displayText = useSmoothStreamText(text, Boolean(streaming), threadId);
  const staticBlocks = useMemo(() => (streaming ? null : getCachedBlocks(text)), [streaming, text]);
  if (!streaming) {
    return (
      <div className="prose-tomia min-w-0 max-w-full space-y-3 break-words text-sm leading-7 text-[var(--text)]">
        {renderMarkdownBlocks(staticBlocks!, false, anchorPrefix, 0, options)}
      </div>
    );
  }
  const { frozen, active } = splitStreamingMarkdown(displayText);
  let offset = 0;
  const frozenOffsets = frozen.map((chunk) => {
    const current = offset;
    offset += countIndexedHeadings(getCachedBlocks(chunk));
    return current;
  });
  return (
    <div className="prose-tomia min-w-0 max-w-full space-y-3 break-words text-sm leading-7 text-[var(--text)]">
      {frozen.map((chunk, i) => (
        <MemoizedMarkdownChunk key={i} chunk={chunk} anchorPrefix={anchorPrefix} headingOffset={frozenOffsets[i] ?? 0} options={options} />
      ))}
      {active ? (
        <MemoizedMarkdownChunk chunk={active} streaming anchorPrefix={anchorPrefix} headingOffset={offset} options={options} />
      ) : (
        <div className="h-4"><span className="streaming-caret" /></div>
      )}
    </div>
  );
});

function renderList(kind: "ul" | "ol", items: MarkdownListItem[], options: RenderOptions, keyBase: number | string): ReactNode {
  const Tag = kind === "ul" ? "ul" : "ol";
  return (
    <Tag key={keyBase} className={`${kind === "ul" ? "list-disc" : "list-decimal"} pl-5 space-y-2 text-[var(--text-secondary)] marker:text-[var(--muted)]`}>
      {items.map((item, i) => {
        const hasCheckbox = item.checked !== undefined;
        return (
          <li key={i} className={hasCheckbox ? "list-none -ml-5" : undefined}>
            <span className="flex items-start gap-2">
              {hasCheckbox && (
                item.checked
                  ? <IconDone size={14} className="mt-1 shrink-0 text-[var(--ok)]" />
                  : <span className="mt-2 h-3 w-3 shrink-0 rounded-md border border-[var(--border-strong)]" />
              )}
              <span className={item.checked ? "line-through text-[var(--muted)]" : undefined}>{renderInline(item.text, options)}</span>
            </span>
            {item.blocks?.length ? <div className="mt-2 space-y-2">{renderMarkdownBlocks(item.blocks, false, undefined, 0, options)}</div> : null}
            {item.children?.map((child, cIdx) => renderList(child.kind, child.items, options, `${keyBase}-${i}-${cIdx}`))}
          </li>
        );
      })}
    </Tag>
  );
}

const calloutMeta: Record<CalloutVariant, { label: string; cls: string; icon: ReactNode }> = {
  note: { label: "说明", cls: "border-[var(--border)] bg-[var(--panel-alt)] text-[var(--text-secondary)]", icon: <IconInfo size={14} /> },
  tip: { label: "提示", cls: "border-[var(--ok)]/20 bg-[var(--ok-soft)] text-[var(--ok)]", icon: <IconDone size={14} /> },
  important: { label: "重要", cls: "border-[var(--link)]/20 bg-[var(--link-soft)] text-[var(--link)]", icon: <IconInfo size={14} /> },
  warning: { label: "注意", cls: "border-[var(--warn)]/20 bg-[var(--warn-soft)] text-[var(--warn)]", icon: <IconWarning size={14} /> },
  caution: { label: "警告", cls: "border-[var(--err)]/20 bg-[var(--err-soft)] text-[var(--err)]", icon: <IconWarning size={14} /> },
};

function CalloutBlock({ variant, lines, blocks, options }: { variant: CalloutVariant; lines: string[]; blocks?: MarkdownBlock[]; options: RenderOptions }) {
  const meta = calloutMeta[variant];
  return (
    <aside className={`rounded-xl border px-4 py-3 surface-card ${meta.cls}`}>
      <div className="mb-1 flex items-center gap-2 text-xs font-medium">{meta.icon}{meta.label}</div>
      <div className="space-y-1 text-[var(--text-secondary)]">
        {blocks?.length ? renderMarkdownBlocks(blocks, false, undefined, 0, options) : lines.map((line, i) => <div key={i}>{renderInline(line, options)}</div>)}
      </div>
    </aside>
  );
}

function ImageLoading({ alt }: { alt: string }) {
  return (
    <div className="flex h-32 items-center justify-center rounded-xl border border-[var(--border)] bg-[var(--panel-alt)] text-[var(--muted)]">
      <span className="flex animate-pulse items-center gap-2 text-xs"><IconImage size={16} />{alt ? `${alt} · ` : ""}正在接收图片…</span>
    </div>
  );
}

export function MarkdownImage({ src, alt, threadId, onPreviewImage }: { src: string; alt?: string; threadId?: string; onPreviewImage?: PreviewImageHandler }) {
  const clean = sanitizeMarkdownImageSrc(src, threadId);
  const [loaded, setLoaded] = useState(() => Boolean(clean && loadedImageUrls.has(clean.url)));
  const [failed, setFailed] = useState(false);
  if (!clean) return null;
  if (clean.kind === "external") {
    return (
      <a href={clean.url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--panel-alt)] px-3 py-2 text-ui text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--hover)]">
        <IconImage size={16} className="shrink-0 text-[var(--muted)]" />
        <span className="min-w-0 flex-1 truncate">{alt || clean.url}</span>
        <span className="text-xs text-[var(--muted)]">外部图片</span>
      </a>
    );
  }
  if (failed) {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--panel-alt)] px-3 py-2 text-ui text-[var(--muted)]">
        <IconImageOff size={16} />图片加载失败{alt ? ` · ${alt}` : ""}
      </div>
    );
  }
  return (
    <figure className="overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--panel-alt)]">
      {!loaded ? <div className="flex h-32 animate-pulse items-center justify-center text-xs text-[var(--muted)]"><IconImage size={16} /></div> : null}
      <button type="button" onClick={() => onPreviewImage?.(clean.url, alt)} className="block w-full cursor-pointer text-left">
        <img src={clean.url} alt={alt ?? ""} onLoad={() => { markImageLoaded(clean.url); setLoaded(true); }} onError={() => setFailed(true)} className={`max-h-96 w-full object-contain ${loaded ? "" : "hidden"}`} />
      </button>
      <figcaption className="flex h-8 items-center justify-between border-t border-[var(--border)] px-3 text-xs text-[var(--muted)]">
        <span className="min-w-0 truncate">{alt || "图片"}</span>
        <a href={clean.url} download className="rounded-md px-2 py-1 transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)]">下载</a>
      </figcaption>
    </figure>
  );
}

const CodeBlock = memo(function CodeBlock({ lang, code, filename, isStreaming, autoCollapse = true, onOpenSandbox, onOpenFile }: { lang: string; code: string; filename?: string; isStreaming?: boolean; autoCollapse?: boolean; onOpenSandbox?: OpenSandboxHandler; onOpenFile?: OpenWorkspaceFile }) {
  const blockRef = useRef<HTMLDivElement | null>(null);
  const [copied, setCopied] = useState(false);
  const [lineNumbers, setLineNumbers] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [expanded, setExpanded] = useState(!autoCollapse);
  const normalized = lang.toLowerCase();
  const category = classifyCodeCategory(lang);
  const diff = category === "diff";
  const lines = code.split("\n");
  const collapsible = !isStreaming && lines.length > 28;
  const shown = collapsible && !expanded ? lines.slice(0, 24).join("\n") : code;
  const ascii = category === "text" && isAsciiDiagram(code);
  const highlightDisabled = diff || category === "text" || Boolean(isStreaming);
  const nearViewport = useNearViewport(blockRef, !highlightDisabled);
  const shikiLines = useShikiLines(shown, lang, highlightDisabled, !nearViewport);
  const fileRef = filename ? parseWorkspaceFileRef(filename) : null;
  const action = "flex h-6 items-center gap-1 rounded-md px-2 text-xs transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer";
  const copy = () => {
    void navigator.clipboard.writeText(category === "shell" ? stripShellPrompts(code) : code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };
  const label = category === "text" ? (ascii ? "图示 (text)" : "text") : formatCodeLangLabel(lang);
  const icon = category === "text" ? null : category === "shell" ? <IconTerminal size={12} /> : category === "diff" ? <IconDiff size={12} /> : <IconFile size={12} />;
  return (
    <div ref={blockRef} className={`overflow-hidden rounded-xl border surface-card ${category === "text" ? "border-[var(--border)]/70 bg-[var(--panel-alt)]/40" : "border-[var(--border)] bg-[var(--code-bg)]"}`}>
      <div className="flex h-9 items-center justify-between border-b border-[var(--border)] bg-[var(--panel)] px-3 text-xs text-[var(--muted)]">
        <span className="flex min-w-0 items-center gap-2">
          <span className="flex items-center gap-2 font-mono">
            {icon}
            {category === "code" ? <span className="h-1.5 w-1.5 rounded-full bg-[var(--tok-fn)]" /> : null}
            {label}
          </span>
          {filename ? (
            fileRef && onOpenFile ? (
              <button type="button" onClick={() => onOpenFile(fileRef.path, fileRef.line)} className="max-w-44 truncate rounded-md px-1 font-mono text-2xs text-[var(--link)] transition-colors hover:bg-[var(--hover)] cursor-pointer">{filename}</button>
            ) : <span className="max-w-44 truncate font-mono text-2xs opacity-80">{filename}</span>
          ) : null}
          <span className="font-mono text-2xs tabular-nums opacity-70">{lines.length} 行</span>
        </span>
        <span className="flex items-center gap-1">
          {(normalized === "html" || normalized === "htm" || normalized === "svg") && !isStreaming && onOpenSandbox ? (
            <Tooltip content="在隔离沙箱中预览"><button type="button" onClick={() => onOpenSandbox({ title: normalized === "svg" ? "SVG 预览" : "HTML 预览", lang: normalized === "svg" ? "svg" : "html", code })} className={action}>预览</button></Tooltip>
          ) : null}
          <Tooltip content="显示或隐藏行号"><button type="button" onClick={() => setLineNumbers((v) => !v)} className={`${action} ${lineNumbers ? "bg-[var(--panel-alt)] text-[var(--text)]" : ""}`}>行号</button></Tooltip>
          <Tooltip content="切换自动换行"><button type="button" onClick={() => setWrap((v) => !v)} className={`${action} ${wrap ? "bg-[var(--panel-alt)] text-[var(--text)]" : ""}`}>换行</button></Tooltip>
          <Tooltip content="复制代码"><button type="button" onClick={copy} className={action}>
            <span className="relative flex">
              <IconCopy size={12} className={`transition-opacity duration-120 ${copied ? "opacity-0" : "opacity-100"}`} />
              <IconCheck size={12} className={`absolute inset-0 text-[var(--ok)] transition-opacity duration-120 ${copied ? "opacity-100" : "opacity-0"}`} />
            </span>
            <span>{copied ? "已复制" : "复制"}</span>
          </button></Tooltip>
        </span>
      </div>
      <div className="relative">
        {diff ? <DiffCode code={shown} /> : (
          <div className="flex">
            {lineNumbers ? (
              <div aria-hidden className={`select-none border-r border-[var(--border)] bg-[var(--panel)]/40 px-3 py-4 text-right font-mono text-2xs tabular-nums text-[var(--muted)]/70 ${ascii ? "ascii-diagram-pre" : "leading-6"}`}>
                {shown.split("\n").map((_, i) => <div key={i}>{i + 1}</div>)}
              </div>
            ) : null}
            <pre className={`min-w-0 flex-1 overflow-x-auto p-4 text-ui ${ascii ? "ascii-diagram-pre" : "leading-6"} ${wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"}`}>
              <code>{isStreaming ? shown : (shikiLines ? renderShikiLines(shikiLines) : (nearViewport ? highlightCode(shown, lang) : shown))}</code>
            </pre>
          </div>
        )}
        {collapsible && !expanded ? <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 code-collapse-fade" /> : null}
      </div>
      {collapsible ? (
        <button type="button" onClick={() => setExpanded((v) => !v)} className="flex h-8 w-full items-center justify-center gap-1 border-t border-[var(--border)] bg-[var(--panel)] text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">
          <IconExpand size={12} />{expanded ? "收起代码" : `展开全部 ${lines.length} 行`}
        </button>
      ) : null}
    </div>
  );
});

function renderShikiLines(lines: ShikiToken[][]): ReactNode {
  return lines.map((line, lineIdx) => (
    <span key={lineIdx} className="block">
      {line.length ? line.map((token, tokenIdx) => {
        const style = {
          "--shiki-light": token.light,
          "--shiki-dark": token.dark,
          ...(token.italic ? { fontStyle: "italic" } : {}),
          ...(token.bold ? { fontWeight: 600 } : {}),
        } as CSSProperties;
        return <span key={tokenIdx} className="shiki-tok" style={style}>{token.content}</span>;
      }) : "\u00A0"}
    </span>
  ));
}

function DiffInlineText({ line, paired, added }: { line: string; paired?: string; added: boolean }) {
  if (!paired) return <>{line}</>;
  const parts = computeInlineDiff(line.slice(1), paired.slice(1));
  const changed = parts.changed;
  return (
    <>
      {line[0]}{parts.prefix}
      {changed ? <span className="rounded-md px-1" style={{ backgroundColor: added ? "var(--diff-add-inline)" : "var(--diff-del-inline)" }}>{changed}</span> : null}
      {parts.suffix}
    </>
  );
}

function DiffCode({ code }: { code: string }) {
  const lines = code.split("\n");
  return (
    <pre className="overflow-x-auto py-2 font-mono text-xs leading-5">
      {lines.map((line, idx) => {
        const del = line.startsWith("-") && !line.startsWith("---");
        const add = line.startsWith("+") && !line.startsWith("+++");
        const header = line.startsWith("---") || line.startsWith("+++");
        const paired = del && lines[idx + 1]?.startsWith("+") && !lines[idx + 1]?.startsWith("+++") ? lines[idx + 1] : add && lines[idx - 1]?.startsWith("-") && !lines[idx - 1]?.startsWith("---") ? lines[idx - 1] : undefined;
        const cls = add
          ? "bg-[var(--diff-add-bg)] text-[var(--diff-add-text)]"
          : del
            ? "bg-[var(--diff-del-bg)] text-[var(--diff-del-text)]"
            : line.startsWith("@@")
              ? "bg-[var(--link-soft)] text-[var(--link)]"
              : header
                ? "font-medium text-[var(--muted)]"
                : "text-[var(--text-secondary)]";
        return <div key={idx} className={`px-4 ${cls}`}>{(del || add) && paired ? <DiffInlineText line={line} paired={paired} added={add} /> : line || " "}</div>;
      })}
    </pre>
  );
}

function FileRefCapsule({ label, path, line, onOpenFile }: { label: string; path: string; line?: number; onOpenFile: OpenWorkspaceFile }) {
  return (
    <button
      type="button"
      onClick={() => onOpenFile(path, line)}
      className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2 py-1 font-mono text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text)] cursor-pointer"
    >
      <IconFile size={12} className="shrink-0 text-[var(--muted)]" />
      <span>{label}</span>
    </button>
  );
}

function InlineMathView({ tex }: { tex: string }) {
  return <Suspense fallback={<span className="font-mono text-ui text-[var(--muted)]">${tex}$</span>}><LazyInlineMath tex={tex} /></Suspense>;
}

function inlineImageToken(tok: string): { alt: string; src: string } | null {
  const m = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(tok);
  return m ? { alt: m[1] ?? "", src: m[2] ?? "" } : null;
}

function inlineMathToken(tok: string): string | null {
  if (tok.startsWith("\\(") && tok.endsWith("\\)")) {
    const inner = tok.slice(2, -2).trim();
    return inner || null;
  }
  const m = /^\$([^\s$](?:[^$\n]*[^\s$])?)\$$/.exec(tok);
  if (!m) return null;
  const tex = m[1] ?? "";
  if (!/[A-Za-z\\^_+=<>*/(){}[\]|~]/.test(tex)) return null;
  if (/^\d+(?:\.\d+)?$/.test(tex)) return null;
  return tex;
}

export function renderInline(text: string, optionsOrOpenFile?: RenderOptions | OpenWorkspaceFile): ReactNode[] {
  const options: RenderOptions = typeof optionsOrOpenFile === "function" ? { onOpenFile: optionsOrOpenFile } : optionsOrOpenFile ?? {};
  const onOpenFile = options.onOpenFile;
  const out: ReactNode[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|!\[[^\]]*\]\(data:image\/[^)\s]*$|!\[[^\]]*\]\([^)\s]+\)|\\\(.*?\\\)|\$[^\s$](?:[^$\n]*[^\s$])?\$|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|(?<![A-Za-z0-9_])\*[^*\n]+\*(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])_[^_\n]+_(?![A-Za-z0-9_]))/g;
  let last = 0;
  let k = 0;
  let m = tokenRe.exec(text);
  while (m) {
    if (m.index > last) out.push(...renderPlainText(text.slice(last, m.index), onOpenFile, k));
    k += 1000;
    const tok = m[0];
    const image = inlineImageToken(tok);
    const math = inlineMathToken(tok);
    if (tok.startsWith("![") && tok.includes("](data:image/") && !tok.endsWith(")")) {
      out.push(<span key={k++} className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2 py-1 text-xs text-[var(--muted)]"><IconImage size={12} />正在接收图片…</span>);
    } else if (image) {
      out.push(<MarkdownImage key={k++} src={image.src} alt={image.alt} threadId={options.threadId} onPreviewImage={options.onPreviewImage} />);
    } else if (math) {
      out.push(<InlineMathView key={k++} tex={math} />);
    } else if (tok.startsWith("`")) {
      const inner = tok.slice(1, -1);
      const ref = onOpenFile ? parseWorkspaceFileRef(inner) : null;
      if (ref && onOpenFile) out.push(<FileRefCapsule key={k++} label={inner} path={ref.path} line={ref.line} onOpenFile={onOpenFile} />);
      else out.push(<code key={k++} className="rounded-md bg-[var(--code-bg)] px-2 py-1 font-mono text-ui text-[var(--text-secondary)] ring-1 ring-[var(--border)]/45">{inner}</code>);
    } else if (tok.startsWith("**")) {
      out.push(<strong key={k++} className="font-semibold text-[var(--text)]">{renderInline(tok.slice(2, -2), options)}</strong>);
    } else if (tok.startsWith("~~")) {
      out.push(<del key={k++} className="line-through text-[var(--muted)]">{renderInline(tok.slice(2, -2), options)}</del>);
    } else if (tok.startsWith("*") || tok.startsWith("_")) {
      out.push(<em key={k++}>{renderInline(tok.slice(1, -1), options)}</em>);
    } else {
      const link = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(tok);
      if (link) {
        out.push(<a key={k++} href={link[2]} target="_blank" rel="noopener noreferrer" className="text-[var(--link)] underline decoration-[var(--link)]/40 underline-offset-2 transition-colors hover:decoration-[var(--link)]">{link[1]}</a>);
      } else {
        out.push(tok);
      }
    }
    last = tokenRe.lastIndex;
    m = tokenRe.exec(text);
  }
  if (last < text.length) out.push(...renderPlainText(text.slice(last), onOpenFile, k + 500));
  return out;
}

function renderPlainText(text: string, onOpenFile: OpenWorkspaceFile | undefined, keyBase: number): ReactNode[] {
  if (!onOpenFile) return [text];
  const out: ReactNode[] = [];
  const fileRe = /(^|[\s(（【<])([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)+\.[A-Za-z0-9]+(?::\d+(?:-\d+)?)?)/g;
  let last = 0;
  let k = 0;
  let m = fileRe.exec(text);
  while (m) {
    const ref = parseWorkspaceFileRef(m[2] ?? "");
    if (!ref) {
      m = fileRe.exec(text);
      continue;
    }
    const start = m.index;
    if (start > last) out.push(text.slice(last, start));
    if (m[1]) out.push(m[1]);
    const label = m[2] ?? ref.path;
    out.push(<FileRefCapsule key={`${keyBase}-f-${k++}`} label={label} path={ref.path} line={ref.line} onOpenFile={onOpenFile} />);
    last = fileRe.lastIndex;
    m = fileRe.exec(text);
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const tokenColor: Record<CodeTokenKind, string> = { kw: "var(--tok-kw)", fn: "var(--tok-fn)", type: "var(--tok-type)", str: "var(--tok-str)", num: "var(--tok-num)", key: "var(--tok-key)", tag: "var(--tok-tag)", com: "var(--tok-com)", flag: "var(--tok-flag)", var: "var(--tok-var)", op: "var(--tok-op)" };

function highlightCode(code: string, lang: string): ReactNode {
  const tokens = tokenizeCode(code, lang);
  if (tokens.length === 1 && !tokens[0]!.kind) return code;
  return tokens.map((token, idx) => token.kind
    ? <span key={idx} style={{ color: tokenColor[token.kind], ...(token.kind === "kw" ? { fontWeight: 500 } : {}), ...(token.kind === "com" ? { fontStyle: "italic" } : {}) }}>{token.text}</span>
    : token.text);
}
