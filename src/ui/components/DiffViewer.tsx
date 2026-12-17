import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { WorkspaceImageDiffResult } from "../../types";
import { IconMention, IconSplitView } from "../icons";
import { useShikiLines, type ShikiToken } from "../shikiHighlight";
import { buildSplitDiffRows, parseUnifiedDiff, type IntralineSpan, type ParsedDiffFile, type ParsedDiffRow, type SplitDiffCell, type SplitDiffRow } from "../diffParse";
import { Tooltip } from "./Overlay";

const DIFF_WRAP_KEY = "tomia.diffWrap";
const DIFF_MODE_KEY = "tomia.diffViewMode";
const VIRTUAL_THRESHOLD = 300;
const ROW_HEIGHT = 20;
const OVERSCAN = 30;

export interface HunkActions {
  onStageHunk?: (file: string, hunkIndex: number) => void;
  onUnstageHunk?: (file: string, hunkIndex: number) => void;
  onDiscardHunk?: (file: string, hunkIndex: number) => void;
  busy?: boolean;
}

function diffLanguage(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? path;
  if (base.startsWith("Dockerfile")) return "dockerfile";
  if (base.startsWith("Makefile")) return "makefile";
  return base.includes(".") ? base.slice(base.lastIndexOf(".") + 1) : "text";
}

function tokenStyle(token: ShikiToken): CSSProperties {
  return {
    "--shiki-light": token.light,
    "--shiki-dark": token.dark,
    ...(token.italic ? { fontStyle: "italic" } : {}),
    ...(token.bold ? { fontWeight: 600 } : {}),
  } as CSSProperties;
}

function renderCodeWithHighlights(
  content: string,
  tokens: ShikiToken[] | undefined,
  highlights: IntralineSpan[] | undefined,
  kind: "add" | "del" | "ctx",
): ReactNode {
  if (!content) return " ";
  const markCls = kind === "add"
    ? "rounded-[2px] bg-[var(--diff-add-gutter)] ring-1 ring-[var(--ok)]/30"
    : kind === "del"
      ? "rounded-[2px] bg-[var(--diff-del-gutter)] ring-1 ring-[var(--err)]/30"
      : "";

  if (!highlights?.length) {
    if (!tokens) return content;
    return tokens.map((token, idx) => <span key={idx} className="shiki-tok" style={tokenStyle(token)}>{token.content}</span>);
  }

  if (!tokens) {
    const out: ReactNode[] = [];
    let cursor = 0;
    highlights.forEach((span, idx) => {
      if (span.start > cursor) out.push(<span key={`p-${idx}`}>{content.slice(cursor, span.start)}</span>);
      out.push(<mark key={`m-${idx}`} className={`text-inherit ${markCls}`}>{content.slice(span.start, span.end)}</mark>);
      cursor = span.end;
    });
    if (cursor < content.length) out.push(<span key="tail">{content.slice(cursor)}</span>);
    return out;
  }

  const out: ReactNode[] = [];
  let pos = 0;
  let spanIdx = 0;
  tokens.forEach((token, tokIdx) => {
    const text = token.content;
    const tokEnd = pos + text.length;
    const style = tokenStyle(token);
    let local = pos;
    let pieceIdx = 0;
    while (local < tokEnd) {
      while (spanIdx < highlights.length && highlights[spanIdx]!.end <= local) spanIdx += 1;
      const span = highlights[spanIdx];
      if (!span || span.start >= tokEnd) {
        out.push(<span key={`${tokIdx}-${pieceIdx++}`} className="shiki-tok" style={style}>{text.slice(local - pos)}</span>);
        local = tokEnd;
      } else if (span.start > local) {
        const cut = Math.min(span.start, tokEnd);
        out.push(<span key={`${tokIdx}-${pieceIdx++}`} className="shiki-tok" style={style}>{text.slice(local - pos, cut - pos)}</span>);
        local = cut;
      } else {
        const cut = Math.min(span.end, tokEnd);
        out.push(<mark key={`${tokIdx}-${pieceIdx++}`} className={`shiki-tok ${markCls}`} style={style}>{text.slice(local - pos, cut - pos)}</mark>);
        local = cut;
      }
    }
    pos = tokEnd;
  });
  return out;
}

function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let cur = el?.parentElement ?? null;
  while (cur) {
    const ov = getComputedStyle(cur).overflowY;
    if (ov === "auto" || ov === "scroll") return cur;
    cur = cur.parentElement;
  }
  return null;
}

function useVirtualWindow(total: number, enabled: boolean, containerRef: React.RefObject<HTMLDivElement | null>): { start: number; end: number; topPad: number; bottomPad: number } {
  const [range, setRange] = useState({ start: 0, end: Math.min(total, 120) });

  useEffect(() => {
    if (!enabled) return;
    const node = containerRef.current;
    const scroller = findScrollParent(node);
    if (!node || !scroller) {
      setRange({ start: 0, end: total });
      return;
    }
    let raf = 0;
    const update = () => {
      raf = 0;
      const nodeRect = node.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const offsetTop = Math.max(0, scrollerRect.top - nodeRect.top);
      const viewHeight = scrollerRect.height || 600;
      const start = Math.max(0, Math.floor(offsetTop / ROW_HEIGHT) - OVERSCAN);
      const end = Math.min(total, Math.ceil((offsetTop + viewHeight) / ROW_HEIGHT) + OVERSCAN);
      setRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
    };
    const schedule = () => { if (!raf) raf = requestAnimationFrame(update); };
    update();
    scroller.addEventListener("scroll", schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", schedule);
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [enabled, total, containerRef]);

  if (!enabled) return { start: 0, end: total, topPad: 0, bottomPad: 0 };
  const clampedEnd = Math.min(total, Math.max(range.start, range.end));
  return {
    start: range.start,
    end: clampedEnd,
    topPad: range.start * ROW_HEIGHT,
    bottomPad: Math.max(0, (total - clampedEnd) * ROW_HEIGHT),
  };
}

export function GutterDiffView({
  text,
  onQuoteLine,
  onAskFile,
  ignoreWhitespace,
  onToggleIgnoreWhitespace,
  hunkActions,
}: {
  text: string;
  onQuoteLine?: (file: string, line: number, code: string) => void;
  onAskFile?: (file: string) => void;
  ignoreWhitespace?: boolean;
  onToggleIgnoreWhitespace?: () => void;
  hunkActions?: HunkActions;
}) {
  const [wrap, setWrap] = useState(() => typeof localStorage !== "undefined" && localStorage.getItem(DIFF_WRAP_KEY) === "1");
  const [split, setSplit] = useState(() => typeof localStorage !== "undefined" && localStorage.getItem(DIFF_MODE_KEY) === "split");
  const files = useMemo(() => parseUnifiedDiff(text), [text]);

  function toggleWrap() {
    const next = !wrap;
    setWrap(next);
    if (typeof localStorage !== "undefined") localStorage.setItem(DIFF_WRAP_KEY, next ? "1" : "0");
  }

  function toggleSplit() {
    const next = !split;
    setSplit(next);
    if (typeof localStorage !== "undefined") localStorage.setItem(DIFF_MODE_KEY, next ? "split" : "inline");
  }

  return (
    <div className="font-mono text-xs leading-5">
      {files.map((section, fileIdx) => (
        <DiffFileSection
          key={`${section.file}-${fileIdx}`}
          section={section}
          split={split}
          wrap={wrap}
          toggleSplit={toggleSplit}
          toggleWrap={toggleWrap}
          ignoreWhitespace={ignoreWhitespace}
          onToggleIgnoreWhitespace={onToggleIgnoreWhitespace}
          onQuoteLine={onQuoteLine}
          onAskFile={onAskFile}
          hunkActions={hunkActions}
        />
      ))}
    </div>
  );
}

function DiffFileSection({
  section,
  split,
  wrap,
  toggleSplit,
  toggleWrap,
  ignoreWhitespace,
  onToggleIgnoreWhitespace,
  onQuoteLine,
  onAskFile,
  hunkActions,
}: {
  section: ParsedDiffFile;
  split: boolean;
  wrap: boolean;
  toggleSplit: () => void;
  toggleWrap: () => void;
  ignoreWhitespace?: boolean;
  onToggleIgnoreWhitespace?: () => void;
  onQuoteLine?: (file: string, line: number, code: string) => void;
  onAskFile?: (file: string) => void;
  hunkActions?: HunkActions;
}) {
  const codeBlock = useMemo(() => section.codeLines.join("\n"), [section.codeLines]);
  const highlighted = useShikiLines(codeBlock, diffLanguage(section.file));
  const splitRows = useMemo<SplitDiffRow[] | null>(() => (split ? buildSplitDiffRows(section.rows) : null), [split, section.rows]);
  const totalRows = splitRows ? splitRows.length : section.rows.length;
  const virtualEnabled = !wrap && totalRows > VIRTUAL_THRESHOLD;
  const bodyRef = useRef<HTMLDivElement>(null);
  const win = useVirtualWindow(totalRows, virtualEnabled, bodyRef);

  const headerBtn = "flex h-6 shrink-0 items-center gap-1 rounded-md px-2 font-sans text-xs font-normal transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer";
  return (
    <section>
      {section.file && (
        <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-y border-[var(--border)] bg-[var(--sidebar)] px-3 py-2 text-xs font-medium text-[var(--text-secondary)]">
          <span className="min-w-0 truncate" title={section.oldFile ? `${section.oldFile} → ${section.file}` : section.file}>
            {section.oldFile ? `${section.oldFile} → ${section.file}` : section.file}
          </span>
          <span className="flex shrink-0 items-center gap-1">
            {onToggleIgnoreWhitespace && (
              <button
                type="button"
                aria-pressed={Boolean(ignoreWhitespace)}
                onClick={onToggleIgnoreWhitespace}
                className={`${headerBtn} ${ignoreWhitespace ? "bg-[var(--panel-alt)] text-[var(--text)]" : "text-[var(--muted)]"}`}
              >
                忽略空白
              </button>
            )}
            <button type="button" aria-pressed={split} onClick={toggleSplit} className={`${headerBtn} ${split ? "bg-[var(--panel-alt)] text-[var(--text)]" : "text-[var(--muted)]"}`}>
              <IconSplitView size={12} />
              <span>{split ? "双栏" : "行内"}</span>
            </button>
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
        <div ref={bodyRef} className={wrap ? "" : "w-max min-w-full"}>
          {win.topPad > 0 && <div style={{ height: win.topPad }} aria-hidden />}
          {splitRows ? (
            splitRows.slice(win.start, win.end).map((row, offset) => {
              const idx = win.start + offset;
              if (row.kind === "pair") {
                return (
                  <div key={idx} className="grid grid-cols-2 divide-x divide-[var(--border)]">
                    <SplitCell cell={row.left} wrap={wrap} file={section.file} tokens={row.left.tokenIndex !== undefined ? highlighted?.[row.left.tokenIndex] : undefined} onQuoteLine={onQuoteLine} />
                    <SplitCell cell={row.right} wrap={wrap} file={section.file} tokens={row.right.tokenIndex !== undefined ? highlighted?.[row.right.tokenIndex] : undefined} onQuoteLine={onQuoteLine} />
                  </div>
                );
              }
              if (row.kind === "hunk") {
                return <HunkHeaderRow key={idx} content={row.content} file={section.file} hunkIndex={row.hunkIndex} actions={hunkActions} />;
              }
              return <div key={idx} className="px-3 py-0.5 font-sans text-xs italic text-[var(--muted)]">{row.content}</div>;
            })
          ) : (
            section.rows.slice(win.start, win.end).map((row, offset) => {
              const idx = win.start + offset;
              return (
                <GutterDiffRow
                  key={idx}
                  row={row}
                  file={section.file}
                  wrap={wrap}
                  tokens={row.tokenIndex !== undefined ? highlighted?.[row.tokenIndex] : undefined}
                  onQuoteLine={onQuoteLine}
                  hunkActions={hunkActions}
                />
              );
            })
          )}
          {win.bottomPad > 0 && <div style={{ height: win.bottomPad }} aria-hidden />}
        </div>
      </div>
    </section>
  );
}

function HunkHeaderRow({ content, file, hunkIndex, actions }: { content: string; file: string; hunkIndex?: number; actions?: HunkActions }) {
  const showActions = Boolean(file && hunkIndex !== undefined && actions && (actions.onStageHunk || actions.onUnstageHunk || actions.onDiscardHunk));
  const btnCls = "rounded px-1.5 py-0.5 font-sans text-2xs font-medium transition-colors disabled:opacity-40 cursor-pointer";
  return (
    <div className="flex items-center justify-between gap-2 border-y border-[var(--border)]/60 bg-[var(--link-soft)] px-3 text-xs leading-5 text-[var(--link)]">
      <span className="min-w-0 truncate">{content}</span>
      {showActions && (
        <span className="flex shrink-0 items-center gap-1">
          {actions?.onStageHunk && (
            <button type="button" disabled={actions.busy} onClick={() => actions.onStageHunk!(file, hunkIndex!)} className={`${btnCls} bg-[var(--ok)]/15 text-[var(--ok)] hover:bg-[var(--ok)]/25`}>
              暂存块
            </button>
          )}
          {actions?.onUnstageHunk && (
            <button type="button" disabled={actions.busy} onClick={() => actions.onUnstageHunk!(file, hunkIndex!)} className={`${btnCls} bg-[var(--panel-alt)] text-[var(--text-secondary)] hover:text-[var(--text)]`}>
              取消暂存
            </button>
          )}
          {actions?.onDiscardHunk && (
            <button type="button" disabled={actions.busy} onClick={() => actions.onDiscardHunk!(file, hunkIndex!)} className={`${btnCls} bg-[var(--err-soft)] text-[var(--err)] hover:bg-[var(--err)]/20`}>
              丢弃块
            </button>
          )}
        </span>
      )}
    </div>
  );
}

function SplitCell({
  cell,
  wrap,
  file,
  tokens,
  onQuoteLine,
}: {
  cell: SplitDiffCell;
  wrap: boolean;
  file: string;
  tokens?: ShikiToken[];
  onQuoteLine?: (file: string, line: number, code: string) => void;
}) {
  const bg = cell.kind === "add"
    ? "bg-[var(--diff-add-bg)] text-[var(--text)]"
    : cell.kind === "del"
      ? "bg-[var(--diff-del-bg)] text-[var(--text)]"
      : cell.kind === "empty"
        ? "bg-[var(--panel)]/30"
        : "text-[var(--text-secondary)]";
  const gutter = cell.kind === "add"
    ? "bg-[var(--diff-add-gutter)] text-[var(--diff-add-text)]"
    : cell.kind === "del"
      ? "bg-[var(--diff-del-gutter)] text-[var(--diff-del-text)]"
      : "text-[var(--muted)] opacity-55";
  const body = cell.kind === "empty"
    ? " "
    : renderCodeWithHighlights(cell.content, tokens, cell.highlights, cell.kind);
  return (
    <div className={`flex min-w-0 leading-5 ${bg}`}>
      {onQuoteLine && cell.lineNo && file && cell.kind !== "empty" ? (
        <button
          type="button"
          onClick={() => onQuoteLine(file, cell.lineNo!, cell.content)}
          className={`w-9 shrink-0 border-r border-[var(--border)] px-1.5 text-right text-2xs leading-5 tabular-nums select-none hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer ${gutter}`}
        >
          {cell.lineNo}
        </button>
      ) : (
        <span className={`w-9 shrink-0 border-r border-[var(--border)] px-1.5 text-right text-2xs leading-5 tabular-nums select-none ${gutter}`}>
          {cell.lineNo ?? ""}
        </span>
      )}
      <span className={`min-w-0 flex-1 px-2 ${wrap ? "whitespace-pre-wrap wrap-anywhere" : "whitespace-pre"}`}>
        {body}
      </span>
    </div>
  );
}

function GutterDiffRow({
  row,
  file,
  wrap,
  tokens,
  onQuoteLine,
  hunkActions,
}: {
  row: ParsedDiffRow;
  file: string;
  wrap: boolean;
  tokens?: ShikiToken[];
  onQuoteLine?: (file: string, line: number, code: string) => void;
  hunkActions?: HunkActions;
}) {
  if (row.kind === "hunk") {
    return <HunkHeaderRow content={row.content} file={file} hunkIndex={row.hunkIndex} actions={hunkActions} />;
  }
  if (row.kind === "meta") {
    return <div className="px-3 text-xs leading-5 font-sans italic text-[var(--muted)]">{row.content}</div>;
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
  const code = renderCodeWithHighlights(row.content, tokens, row.highlights, row.kind);
  return (
    <div className={`flex border-l-2 leading-5 ${lineCls}`}>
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

export function ImageDiffView({ diff }: { diff: WorkspaceImageDiffResult }) {
  const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
  return (
    <div className="grid grid-cols-1 gap-3 p-3 sm:grid-cols-2">
      <div className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-3">
        <div className="mb-2 flex items-center justify-between text-xs text-[var(--err)]">
          <span className="font-medium">修改前</span>
          {diff.old && <span className="font-mono text-2xs text-[var(--muted)]">{fmtBytes(diff.old.size)}</span>}
        </div>
        {diff.old ? (
          <img src={diff.old.data_url} alt={`${diff.path} (before)`} className="max-h-72 w-full rounded-lg bg-[var(--bg)] object-contain" />
        ) : (
          <div className="flex h-36 items-center justify-center rounded-lg bg-[var(--bg)] text-xs text-[var(--muted)]">新增图片（无旧版本）</div>
        )}
      </div>
      <div className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-3">
        <div className="mb-2 flex items-center justify-between text-xs text-[var(--ok)]">
          <span className="font-medium">修改后</span>
          {diff.new && <span className="font-mono text-2xs text-[var(--muted)]">{fmtBytes(diff.new.size)}</span>}
        </div>
        {diff.new ? (
          <img src={diff.new.data_url} alt={`${diff.path} (after)`} className="max-h-72 w-full rounded-lg bg-[var(--bg)] object-contain" />
        ) : (
          <div className="flex h-36 items-center justify-center rounded-lg bg-[var(--bg)] text-xs text-[var(--muted)]">图片已删除</div>
        )}
      </div>
    </div>
  );
}
