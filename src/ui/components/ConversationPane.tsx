import { TurnSnapshotBar, type TurnSnapshotSummary } from "./TurnSnapshotBar";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { IconGlobe,
  IconArrowDown, IconBranch, IconCheck, IconClose, IconCopy, IconFile, IconMention, IconRefresh, IconEdit, IconWarning,
} from "../icons";
import type { ContextAttachment, AssistantTurnMetrics, ImageAttachment, ThreadItemRecord, ThreadRecord } from "../../types";
import { artifactRawUrl } from "../api";
import { dispatchComposerCommand } from "../composerBridge";
import { openArtifactInInspector, forkThread } from "../threadActions";
import { shallowEqual, store, useWorkbenchSelector } from "../store";
import { pushToast } from "../toast";
import { extractLatestTodos, extractTurnFileChanges } from "../turnInsights";
import { MarkdownView, type OpenSandboxHandler } from "./MarkdownView";
import { buildConversationTurns, shouldShowOutline, type TurnSection } from "../outline";
import { formatUserMessageText, parseUserMessageText } from "../messageUtils";
import { formatSmartDuration, formatTokenCount } from "../formatUtils";
import { formatSnippetMeta, parsePastedContentBlocks, stripPastedMarkersForPlainText } from "../pasteUtils";
import { Dialog, Tooltip, hasOpenLayer } from "./Overlay";
import { isTurnActive } from "./ComposerStatus";
import { ExecutionTraceBox, groupExecutionTraces, type TurnTimelineBlock } from "./ToolTimeline";
import { isTodoTool, resolvePendingApprovalQueue, type PendingApprovalQueue } from "../timelineUtils";
import { AssistantImageGallery, LiveAssistantTail, LiveExecutionTraceBox, LiveTurnFooter, TurnChangesStrip, TurnChecklistCard } from "./TurnInsightsBar";
import { NoticeRow } from "./ConversationNotices";
import { AssistantReplyCardForItem } from "./AssistantReplyCard";
import { turnMeasureKey, useConversationVirtualizer } from "../virtualTurns";
const QuestionCard = lazy(() => import("./QuestionCard").then((m) => ({ default: m.QuestionCard })));
const ApprovalCard = lazy(() => import("./ApprovalCard").then((m) => ({ default: m.ApprovalCard })));
const ConversationOutline = lazy(() => import("./ConversationOutline").then((m) => ({ default: m.ConversationOutline })));
const StickyTurnBar = lazy(() => import("./ConversationOutline").then((m) => ({ default: m.StickyTurnBar })));
const ConversationSearchBar = lazy(() => import("./ConversationSearchBar").then((m) => ({ default: m.ConversationSearchBar })));
const CollabProgressBar = lazy(() => import("./CollabViews").then((m) => ({ default: m.CollabProgressBar })));
const CollabRoleBadge = lazy(() => import("./CollabViews").then((m) => ({ default: m.CollabRoleBadge })));
const CollabCard = lazy(() => import("./CollabViews").then((m) => ({ default: m.CollabCard })));

const openFilePreviewStable = (path: string, line?: number): void => { void store.openFilePreview(path, line); };
const openFileInInspectorStable = (file: string): void => { void store.openFileInInspector(file); };
const openSandboxStable = (payload: { title: string; lang: "html" | "svg"; code: string }): void => { store.openSandboxPreview(payload); };

function isLastTurnSeq(turns: TurnSection[], turn: TurnSection): boolean { return turns.at(-1)?.seq === turn.seq; }

const savedScrollTop = new Map<string, number>();
const savedAutoFollow = new Map<string, boolean>();

function FloatingScrollButton({
  thread,
  pendingTurnSeq,
  pendingApprovalId,
  pendingApprovalKind,
  pendingApprovalCount,
  onJump,
  onScrollToBottom,
}: {
  thread: ThreadRecord;
  pendingTurnSeq?: number;
  pendingApprovalId?: string;
  pendingApprovalKind?: "permission" | "question" | "escalation";
  pendingApprovalCount?: number;
  onJump: (anchorId: string, turnSeq?: number) => void;
  onScrollToBottom: () => void;
}) {
  const liveRate = useWorkbenchSelector((s) => s.streamStatsByThread[thread.id]?.liveTokensPerSec ?? 0);
  const countSuffix = pendingApprovalCount && pendingApprovalCount > 1 ? `（${pendingApprovalCount}）` : "";
  return (
    <button
      type="button"
      onClick={() => {
        if (pendingApprovalId) onJump(`approval-${pendingApprovalId}`, pendingTurnSeq);
        else onScrollToBottom();
      }}
      className={`absolute bottom-4 left-1/2 z-20 flex h-8 -translate-x-1/2 items-center gap-2 rounded-full border px-3 text-xs font-medium animate-pop-in surface-popover transition-colors cursor-pointer ${pendingApprovalId ? "border-[var(--warn)]/45 text-[var(--warn)] hover:bg-[var(--warn-soft)]" : "border-[var(--border-strong)] text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
    >
      {pendingApprovalId ? <span className="relative flex items-center"><IconWarning size={14} /><span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-[var(--warn)] animate-pulse" /></span> : <IconArrowDown size={14} />}
      <span>{pendingApprovalId ? (pendingApprovalKind === "question" ? `待回答问题${countSuffix} · 点击定位` : `待确认操作${countSuffix} · 点击定位`) : isTurnActive(thread) ? `正在输出${liveRate > 0 ? ` · ${liveRate.toFixed(1)} tok/s` : ""}` : "回到底部"}</span>
    </button>
  );
}

export function ConversationPane({
  outlineOpen = false,
  onOutlineOpenChange,
  searchOpen = false,
  onSearchOpenChange,
  onEditUserMessage,
}: {
  outlineOpen?: boolean;
  onOutlineOpenChange?: (open: boolean) => void;
  searchOpen?: boolean;
  onSearchOpenChange?: (open: boolean) => void;
  onEditUserMessage?: (body: string, files: string[]) => void;
}) {
  const state = useWorkbenchSelector((s) => ({
    activeKind: s.activeKind,
    activeThreadId: s.activeThreadId,
    thread: s.activeThreadId ? s.threads.find((t) => t.id === s.activeThreadId) : undefined,
    loadedItems: s.activeThreadId ? s.itemsByThread[s.activeThreadId] : undefined,
    collabRun: s.activeThreadId ? s.collabRunsByThread[s.activeThreadId] : undefined,
    livePhase: s.activeThreadId ? s.livePhaseByThread[s.activeThreadId] : undefined,
  }), shallowEqual);
  const thread = state.thread;
  const items = state.loadedItems ?? [];
  const collabRun = state.collabRun;

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const autoFollowRef = useRef(true);
  const sentinelVisibleRef = useRef(true);
  const touchYRef = useRef<number | undefined>(undefined);
  const lastScrollTopRef = useRef<number | undefined>(undefined);
  const flashTimerRef = useRef<number | undefined>(undefined);
  const flashFrameRef = useRef<number | undefined>(undefined);
  const flashTargetRef = useRef<HTMLElement | null>(null);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [collapsedTurns, setCollapsedTurns] = useState<Set<number>>(new Set());
  const [activeTurnSeq, setActiveTurnSeq] = useState<number | undefined>();
  const [activeAnchorId, setActiveAnchorId] = useState<string | undefined>();
  const [activeTurnTall, setActiveTurnTall] = useState(false);
  const [showSticky, setShowSticky] = useState(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [selectedQuote, setSelectedQuote] = useState<string>("");
  const baselineSeq = useRef<{ thread?: string; seq?: number }>({});
  const spyRefreshRef = useRef<(() => void) | null>(null);
  const turnActiveNow = isTurnActive(thread);
  const turnActiveRef = useRef(turnActiveNow);
  turnActiveRef.current = turnActiveNow;

  const structure = useMemo(() => buildConversationTurns(items), [items]);
  const { leading, turns } = structure;
  const pendingQueue = useMemo(() => resolvePendingApprovalQueue(items), [items]);
  const virtual = useConversationVirtualizer({
    threadId: thread?.id,
    turns,
    collapsedTurns,
    initialScrollTop: thread?.id ? savedScrollTop.get(thread.id) : undefined,
    scrollRef,
    autoFollowRef,
  });
  const virtualHandleScrollRef = useRef(virtual.handleScroll);
  virtualHandleScrollRef.current = virtual.handleScroll;

  if (thread && baselineSeq.current.thread !== thread.id) baselineSeq.current = { thread: thread.id };
  if (thread && state.loadedItems && baselineSeq.current.seq === undefined) {
    baselineSeq.current.seq = state.loadedItems.reduce((max, row) => Math.max(max, row.seq), 0);
  }
  const baseline = baselineSeq.current.seq ?? Number.MAX_SAFE_INTEGER;

  const [prevTurnCount, setPrevTurnCount] = useState(turns.length);
  if (turns.length !== prevTurnCount) {
    if (turns.length > prevTurnCount) {
      autoFollowRef.current = true;
      if (scrolledUp) setScrolledUp(false);
      virtual.scrollToBottom();
    }
    setPrevTurnCount(turns.length);
  }

  const latestRef = useRef({ turns, activeTurnSeq, collapsedTurns });
  latestRef.current = { turns, activeTurnSeq, collapsedTurns };

  function toggleTurnCollapse(seq: number) {
    setCollapsedTurns((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  }

  function jumpTo(anchorId: string, turnSeq?: number) {
    if (turnSeq !== undefined && latestRef.current.collapsedTurns.has(turnSeq)) {
      setCollapsedTurns((prev) => {
        const next = new Set(prev);
        next.delete(turnSeq);
        return next;
      });
    }
    autoFollowRef.current = false;
    setScrolledUp(true);
    const alreadyMounted = Boolean(document.getElementById(anchorId));
    if (!alreadyMounted && turnSeq !== undefined) {
      const idx = latestRef.current.turns.findIndex((t) => t.seq === turnSeq);
      if (idx >= 0) virtual.scrollToTurnIndex(idx);
    }
    const scrollAndFlash = () => {
      const target = document.getElementById(anchorId);
      if (!target) return;
      target.scrollIntoView({ behavior: alreadyMounted ? "smooth" : "auto", block: "start" });
      flashTargetRef.current = target;
      target.classList.add("flash-anchor");
    };
    flashTargetRef.current?.classList.remove("flash-anchor");
    if (flashFrameRef.current !== undefined) window.cancelAnimationFrame(flashFrameRef.current);
    if (flashTimerRef.current !== undefined) window.clearTimeout(flashTimerRef.current);
    flashFrameRef.current = window.requestAnimationFrame(() => {
      if (alreadyMounted) scrollAndFlash();
      else flashFrameRef.current = window.requestAnimationFrame(scrollAndFlash);
    });
    flashTimerRef.current = window.setTimeout(() => {
      flashTargetRef.current?.classList.remove("flash-anchor");
      flashTargetRef.current = null;
    }, 900);
  }

  function jumpRelativeTurn(delta: -1 | 1) {
    const { turns: current, activeTurnSeq: activeSeq } = latestRef.current;
    if (current.length === 0) return;
    const currentIndex = activeSeq === undefined ? -1 : current.findIndex((turn) => turn.seq === activeSeq);
    const base = currentIndex >= 0 ? currentIndex : (delta > 0 ? -1 : current.length);
    const target = current[Math.max(0, Math.min(current.length - 1, base + delta))];
    if (target) jumpTo(target.anchorId, target.seq);
  }

  function scrollToBottom() {
    autoFollowRef.current = true;
    setScrolledUp(false);
    const jumpInstant = virtual.window.virtualized && virtual.window.endIndex < turns.length - 1;
    virtual.scrollToBottom();
    const el = scrollRef.current;
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: jumpInstant ? "auto" : "smooth" });
      if (jumpInstant) {
        window.requestAnimationFrame(() => {
          if (autoFollowRef.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        });
      }
    }
  }

  function unlockAutoFollow() {
    const el = scrollRef.current;
    if (!el || el.scrollHeight - el.scrollTop - el.clientHeight <= 24) return;
    autoFollowRef.current = false;
    setScrolledUp(true);
  }

  function onScroll() {
    const el = scrollRef.current;
    if (!el) return;
    if (thread?.id) {
      savedScrollTop.set(thread.id, el.scrollTop);
      savedAutoFollow.set(thread.id, autoFollowRef.current);
    }
    const previousScrollTop = lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;
    if (previousScrollTop !== undefined && el.scrollTop < previousScrollTop && !sentinelVisibleRef.current) {
      autoFollowRef.current = false;
      setScrolledUp(true);
    }
    virtual.handleScroll(el.scrollTop, el.clientHeight);
    setShowSticky(el.scrollTop > 48);
  }

  const scrollContainerRef = useCallback((node: HTMLDivElement | null) => {
    scrollRef.current = node;
    if (!node) return;
    const tid = thread?.id;
    const savedTop = tid ? savedScrollTop.get(tid) : undefined;
    if (savedTop !== undefined) {
      node.scrollTop = savedTop;
      autoFollowRef.current = savedAutoFollow.get(tid ?? "") ?? true;
    } else {
      node.scrollTop = node.scrollHeight;
    }

    let wasZeroHeight = node.clientHeight === 0;
    if (node.clientHeight > 0) virtualHandleScrollRef.current(node.scrollTop, node.clientHeight);
    const containerObserver = new ResizeObserver(() => {
      if (wasZeroHeight && node.clientHeight > 0 && tid) {
        const top = savedScrollTop.get(tid);
        if (top !== undefined) {
          autoFollowRef.current = savedAutoFollow.get(tid) ?? true;
          node.scrollTop = top;
        }
      }
      if (node.clientHeight > 0) virtualHandleScrollRef.current(node.scrollTop, node.clientHeight);
      wasZeroHeight = node.clientHeight === 0;
    });
    containerObserver.observe(node);

    let followFrame: number | undefined;
    const contentObserver = new ResizeObserver(() => {
      if (followFrame !== undefined) return;
      followFrame = window.requestAnimationFrame(() => {
        followFrame = undefined;
        if (autoFollowRef.current) node.scrollTop = node.scrollHeight;
      });
    });
    if (contentRef.current) contentObserver.observe(contentRef.current);

    const sentinelObserver = new IntersectionObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      sentinelVisibleRef.current = entry.isIntersecting;
      if (entry.isIntersecting) {
        autoFollowRef.current = true;
        setScrolledUp(false);
      } else if (!autoFollowRef.current) {
        setScrolledUp(true);
      }
    }, { root: node, rootMargin: "0px 0px 40px 0px", threshold: 0 });
    if (sentinelRef.current) sentinelObserver.observe(sentinelRef.current);

    const spyEntries = new Map<Element, IntersectionObserverEntry>();
    const headingOrder = (id: string): [number, number] => {
      const match = /^turn-(\d+)-h-(\d+)$/.exec(id);
      return match ? [Number(match[1]), Number(match[2])] : [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER];
    };
    const recomputeSpy = () => {
      let rootTop = 0;
      let hasRoot = false;
      const sections: IntersectionObserverEntry[] = [];
      const headings: IntersectionObserverEntry[] = [];
      for (const [el, entry] of spyEntries) {
        if (!hasRoot && entry.rootBounds) { rootTop = entry.rootBounds.top; hasRoot = true; }
        if ((el as HTMLElement).dataset?.turnSeq) sections.push(entry);
        else headings.push(entry);
      }
      if (!hasRoot) return;
      const line = rootTop + 48;
      const byTurnSeq = (a: IntersectionObserverEntry, b: IntersectionObserverEntry) =>
        Number((a.target as HTMLElement).dataset.turnSeq) - Number((b.target as HTMLElement).dataset.turnSeq);
      const sortedSections = sections.sort(byTurnSeq);
      const visibleSections = sortedSections.filter((entry) => entry.isIntersecting);
      let activeSection: IntersectionObserverEntry | undefined = visibleSections[0];
      if (!activeSection) {
        for (const entry of sortedSections) {
          if (entry.boundingClientRect.top <= line) activeSection = entry;
        }
        activeSection ??= sortedSections[0];
      }
      const nextTurnSeq = activeSection ? Number((activeSection.target as HTMLElement).dataset.turnSeq) : undefined;
      const nextTurnTall = activeSection ? (activeSection.target as HTMLElement).offsetHeight > node.clientHeight * 1.25 : false;
      let nextAnchorId: string | undefined;
      const byHeadingOrder = (a: IntersectionObserverEntry, b: IntersectionObserverEntry) => {
        const [sa, ha] = headingOrder((a.target as HTMLElement).id);
        const [sb, hb] = headingOrder((b.target as HTMLElement).id);
        return sa !== sb ? sa - sb : ha - hb;
      };
      const sortedHeadings = headings.sort(byHeadingOrder);
      const visibleHeadings = sortedHeadings.filter((entry) => entry.isIntersecting);
      if (visibleHeadings.length > 0) {
        nextAnchorId = (visibleHeadings[0]!.target as HTMLElement).id;
      } else {
        for (const entry of sortedHeadings) {
          if (entry.boundingClientRect.top <= line + 72) nextAnchorId = (entry.target as HTMLElement).id;
        }
      }
      setActiveTurnSeq((prev) => prev === nextTurnSeq ? prev : nextTurnSeq);
      setActiveTurnTall((prev) => prev === nextTurnTall ? prev : nextTurnTall);
      setActiveAnchorId((prev) => prev === nextAnchorId ? prev : nextAnchorId);
    };
    const spyObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) spyEntries.set(entry.target, entry);
      recomputeSpy();
    }, { root: node, rootMargin: "-48px 0px -65% 0px", threshold: [0, 1] });
    const observed = new Set<Element>();
    const observeSpyTargets = () => {
      const content = contentRef.current;
      if (!content) return;
      const current = new Set<Element>(content.querySelectorAll('[data-turn-seq], [id^="turn-"][id*="-h-"]'));
      for (const el of observed) {
        if (!current.has(el)) {
          spyObserver.unobserve(el);
          observed.delete(el);
          spyEntries.delete(el);
        }
      }
      for (const el of current) {
        if (!observed.has(el)) {
          spyObserver.observe(el);
          observed.add(el);
        }
      }
    };
    observeSpyTargets();
    spyRefreshRef.current = observeSpyTargets;
    let spyFrame: number | undefined;
    const mutationObserver = new MutationObserver((mutations) => {
      if (turnActiveRef.current || spyFrame !== undefined) return;
      if (mutations.some((m) => m.addedNodes.length > 0 || m.removedNodes.length > 0)) {
        spyFrame = window.requestAnimationFrame(() => {
          spyFrame = undefined;
          observeSpyTargets();
        });
      }
    });
    if (contentRef.current) mutationObserver.observe(contentRef.current, { childList: true, subtree: true });

    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
      const { turns: current, activeTurnSeq: activeSeq } = latestRef.current;
      if (current.length === 0 || hasOpenLayer()) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName)) return;
      event.preventDefault();
      const currentIndex = activeSeq === undefined ? -1 : current.findIndex((turn) => turn.seq === activeSeq);
      const delta = event.key === "ArrowUp" ? -1 : 1;
      const base = currentIndex >= 0 ? currentIndex : (delta > 0 ? -1 : current.length);
      const target = current[Math.max(0, Math.min(current.length - 1, base + delta))];
      if (target) jumpTo(target.anchorId, target.seq);
    };
    window.addEventListener("keydown", onKeyDown);

    return () => {
      containerObserver.disconnect();
      contentObserver.disconnect();
      if (followFrame !== undefined) window.cancelAnimationFrame(followFrame);
      if (spyFrame !== undefined) window.cancelAnimationFrame(spyFrame);
      sentinelObserver.disconnect();
      spyObserver.disconnect();
      mutationObserver.disconnect();
      spyRefreshRef.current = null;
      window.removeEventListener("keydown", onKeyDown);
      if (flashFrameRef.current !== undefined) window.cancelAnimationFrame(flashFrameRef.current);
      if (flashTimerRef.current !== undefined) window.clearTimeout(flashTimerRef.current);
      flashTargetRef.current?.classList.remove("flash-anchor");
      flashTargetRef.current = null;
      scrollRef.current = null;
    };
  }, [thread?.id]);

  useEffect(() => {
    if (!turnActiveNow) spyRefreshRef.current?.();
  }, [turnActiveNow, turns.length, virtual.window.startIndex, virtual.window.endIndex]);

  if (!thread) return null;

  const latestErrorIndex = items.findLastIndex((row) => row.kind === "notice" && row.data.kind === "error");
  const retryUser = latestErrorIndex >= 0 ? [...items.slice(0, latestErrorIndex)].reverse().find((row) => row.kind === "user") : undefined;
  const retrySeq = latestErrorIndex >= 0 && retryUser && !isTurnActive(thread) ? items[latestErrorIndex]?.seq : undefined;
  const retryText = String(retryUser?.data.text ?? "");
  const retryImages = (Array.isArray(retryUser?.data.images) ? retryUser.data.images : []) as ImageAttachment[];
  const activeTurn = turns.find((turn) => turn.seq === activeTurnSeq);
  const pendingTurn = pendingQueue.activeSeq !== undefined ? turns.find((turn) => turn.bodyItems.some((row) => row.seq === pendingQueue.activeSeq)) : undefined;
  const pendingApprovalId = pendingQueue.activeId;
  const pendingApprovalKind = pendingQueue.activeItem?.data.kind as TurnSection["pendingApprovalKind"] | undefined;
  const pendingApprovalCount = pendingQueue.pendingItems.length;
  const turnActive = isTurnActive(thread);

  function renderTranscriptItem(item: ThreadItemRecord, turn?: TurnSection, isLastTurn = false) {
    return (
      <TranscriptRow
        item={item}
        threadId={thread?.id}
        thread={thread}
        pendingQueue={pendingQueue}
        isLastTurn={isLastTurn}
        isFresh={item.seq > baseline}
        onPreviewImage={setLightbox}
        onOpenSandbox={openSandboxStable}
        fullText={turn ? turn.bodyItems.filter((row) => row.kind === "assistant").map((row) => String(row.data.text ?? "").trim()).filter(Boolean).join("\n\n") : undefined}
        onRegenerate={turn && thread && isLastTurnSeq(turns, turn) && !turnActive && thread.interaction_mode !== "collab" ? () => store.sendMessage(thread.id, String(turn.userItem.data.text ?? ""), (Array.isArray(turn.userItem.data.images) ? turn.userItem.data.images : []) as ImageAttachment[]) : undefined}
        onEditUserMessage={onEditUserMessage}
        onRetry={item.seq === retrySeq && thread ? () => store.sendMessage(thread.id, retryText, retryImages) : undefined}
      />
    );
  }

  function renderBlock(block: TurnTimelineBlock, idx: number, isLastTurn: boolean, isLastBlock: boolean, turn?: TurnSection) {
    if (block.type === "trace") {
      const key = `trace-${block.items[0]?.seq ?? idx}`;
      if (isLastTurn && isLastBlock && turnActive) {
        return <LiveExecutionTraceBox key={key} items={block.items} cwd={thread?.cwd} threadId={thread!.id} includeLiveThinking live onOpenFile={openFileInInspectorStable} />;
      }
      return <ExecutionTraceBox key={key} items={block.items} cwd={thread?.cwd} threadId={thread!.id} onOpenFile={openFileInInspectorStable} />;
    }
    const item = block.item;
    const fresh = item.seq > baseline && item.kind !== "assistant" ? "animate-item-in" : "";
    return (
      <div key={`${item.seq}-${item.item_key ?? ""}`} className={`min-w-0 max-w-full ${fresh}`}>
        {renderTranscriptItem(item, turn, isLastTurn)}
      </div>
    );
  }

  function captureSelectionQuote() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) { if (selectedQuote) setSelectedQuote(""); return; }
    const text = sel.toString().trim();
    if (text.length < 3 || !contentRef.current?.contains(sel.anchorNode)) { if (selectedQuote) setSelectedQuote(""); return; }
    setSelectedQuote(text);
  }

  function quoteSelectionToComposer() {
    if (!selectedQuote) return;
    dispatchComposerCommand({ type: "quote", quote: selectedQuote });
    window.getSelection()?.removeAllRanges();
    setSelectedQuote("");
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {searchOpen && (
        <Suspense fallback={null}>
          <ConversationSearchBar turns={turns} onJump={jumpTo} onClose={() => onSearchOpenChange?.(false)} />
        </Suspense>
      )}
      {showSticky && activeTurn && (activeTurnTall || activeTurn.toolCount >= 4 || collapsedTurns.has(activeTurn.seq)) && !searchOpen && (
        <Suspense fallback={null}>
          <StickyTurnBar
            turn={activeTurn}
            totalTurns={turns.length}
            collapsed={collapsedTurns.has(activeTurn.seq)}
            onToggleCollapse={() => toggleTurnCollapse(activeTurn.seq)}
            onPrev={() => jumpRelativeTurn(-1)}
            onNext={() => jumpRelativeTurn(1)}
          />
        </Suspense>
      )}

      {collabRun && <Suspense fallback={null}><CollabProgressBar thread={thread} run={collabRun} /></Suspense>}

      <div
        ref={scrollContainerRef}
        onScroll={onScroll}
        onMouseUp={captureSelectionQuote}
        onWheel={(event) => { if (event.deltaY < 0) unlockAutoFollow(); }}
        onTouchStart={(event) => { touchYRef.current = event.touches[0]?.clientY; }}
        onTouchMove={(event) => {
          const y = event.touches[0]?.clientY;
          const last = touchYRef.current;
          touchYRef.current = y;
          if (y !== undefined && last !== undefined && y - last > 0) unlockAutoFollow();
        }}
        onTouchEnd={() => { touchYRef.current = undefined; }}
        style={{ overflowAnchor: "auto" }}
        className="relative flex-1 overflow-y-auto px-6 md:px-12 pt-8 pb-12"
      >
        <div ref={contentRef} className="mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-8">
          {groupExecutionTraces(leading.filter((item) => !pendingQueue.queuedSeqs.has(item.seq))).map((block, idx) => renderBlock(block, idx, false, false, undefined))}
          {turns.length > 0 && (
            <div ref={virtual.turnsWrapperRef} className="flex flex-col">
              {virtual.window.topSpacerPx > 0 && <div aria-hidden="true" style={{ height: virtual.window.topSpacerPx }} />}
              {turns.slice(virtual.window.startIndex, virtual.window.endIndex + 1).map((turn, sliceOffset) => {
                const turnIndex = virtual.window.startIndex + sliceOffset;
                const collapsed = collapsedTurns.has(turn.seq);
                const measureKey = turnMeasureKey(turn.seq, collapsed);
                const fresh = turn.seq > baseline ? "animate-item-in" : "";
                const isLastTurn = turnIndex === turns.length - 1;
                const turnTodos = extractLatestTodos(turn.bodyItems);
                const blocks = groupExecutionTraces(turn.bodyItems.filter((item) => !pendingQueue.queuedSeqs.has(item.seq) && !isTodoTool(item)));
                return (
                  <div
                    key={turn.anchorId}
                    ref={virtual.window.virtualized ? (el) => virtual.measureTurn(turnIndex, measureKey, el) : undefined}
                    className={turnIndex > 0 ? "pt-14" : undefined}
                  >
                    <section
                      id={turn.anchorId}
                      data-turn-seq={turn.seq}
                      className={`min-w-0 max-w-full scroll-mt-12 flex flex-col gap-5 ${turnIndex > 0 ? "pt-6 border-t border-[var(--border)]/60" : ""} ${!virtual.window.virtualized && !isLastTurn && !collapsed ? "turn-section-history" : ""} ${fresh}`}
                    >
                      <TranscriptRow
                        item={turn.userItem}
                        threadId={thread.id}
                        thread={thread}
                        onPreviewImage={setLightbox}
                        onOpenSandbox={openSandboxStable}
                        onEditUserMessage={onEditUserMessage}
                      />
                      {collapsed ? (
                        <div className="flex h-8 items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)]/70 px-3 text-xs text-[var(--muted)] surface-card">
                          <span className="min-w-0 flex-1 truncate">
                            已收起本轮回复{turn.toolCount > 0 ? ` · ${turn.toolCount} 步` : ""}{turn.headings.length > 0 ? ` · ${turn.headings.length} 节` : ""}
                          </span>
                          <button
                            type="button"
                            onClick={() => toggleTurnCollapse(turn.seq)}
                            className="shrink-0 rounded-md px-2 font-medium transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                          >
                            展开本轮
                          </button>
                        </div>
                      ) : (
                        <>
                          {turnTodos && (
                            <TurnChecklistCard
                              snapshot={turnTodos}
                              active={isLastTurn && turnActive}
                              defaultOpen={isLastTurn || turnTodos.done < turnTodos.total}
                            />
                          )}
                          {blocks.map((block, blockIndex) => renderBlock(block, blockIndex, isLastTurn, blockIndex === blocks.length - 1, turn))}
                          {isLastTurn && turnActive && blocks.at(-1)?.type !== "trace" && (
                            <LiveExecutionTraceBox items={[]} cwd={thread.cwd} threadId={thread.id} includeLiveThinking live onOpenFile={openFileInInspectorStable} />
                          )}
                          {isLastTurn && <LiveAssistantTail threadId={thread.id} onOpenFile={openFilePreviewStable} onPreviewImage={setLightbox} onOpenSandbox={openSandboxStable} />}
                          {(!isLastTurn || !turnActive) && (
                            <TurnChangesStrip
                              files={extractTurnFileChanges(turn.bodyItems, thread.cwd)}
                              onOpenFile={openFileInInspectorStable}
                              onOpenDiff={() => store.showInspectorDiff()}
                            />
                          )}
                        </>
                      )}
                    </section>
                  </div>
                );
              })}
              {virtual.window.bottomSpacerPx > 0 && <div aria-hidden="true" style={{ height: virtual.window.bottomSpacerPx }} />}
            </div>
          )}

          {turns.length === 0 && turnActive && (
            <LiveExecutionTraceBox items={[]} cwd={thread.cwd} threadId={thread.id} includeLiveThinking live onOpenFile={openFileInInspectorStable} />
          )}
          {turns.length === 0 && <LiveAssistantTail threadId={thread.id} onOpenFile={openFilePreviewStable} onPreviewImage={setLightbox} onOpenSandbox={openSandboxStable} />}

          {(turnActive || state.livePhase?.phase === "starting" || state.livePhase?.phase === "compacting") && <LiveTurnFooter thread={thread} items={items} />}

          <div ref={sentinelRef} className="h-px w-full shrink-0" aria-hidden="true" />
        </div>
      </div>

      {(shouldShowOutline(turns) || outlineOpen) && (
        <Suspense fallback={null}>
          <ConversationOutline
            turns={turns}
            activeTurnSeq={activeTurnSeq}
            activeAnchorId={activeAnchorId}
            open={outlineOpen}
            onOpenChange={onOutlineOpenChange ?? (() => undefined)}
            onJump={jumpTo}
          />
        </Suspense>
      )}

      {selectedQuote && (
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={quoteSelectionToComposer}
          className={`absolute ${scrolledUp ? "bottom-14" : "bottom-4"} left-1/2 z-20 flex h-8 -translate-x-1/2 items-center gap-2 rounded-full border border-[var(--border-strong)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text)] animate-pop-in surface-popover transition-colors hover:bg-[var(--hover)] cursor-pointer`}
        >
          <IconMention size={12} className="shrink-0 text-[var(--link)]" />
          <span>引用所选内容追问</span>
        </button>
      )}

      {scrolledUp && (
        <FloatingScrollButton
          thread={thread}
          pendingTurnSeq={pendingTurn?.seq}
          pendingApprovalId={pendingApprovalId}
          pendingApprovalKind={pendingApprovalKind}
          pendingApprovalCount={pendingApprovalCount}
          onJump={jumpTo}
          onScrollToBottom={scrollToBottom}
        />
      )}

      <Dialog open={Boolean(lightbox)} onClose={() => setLightbox(null)} label="图片预览" overlayClassName="bg-black/75" className="flex max-h-full max-w-full items-center justify-center">
        {lightbox ? <a href={lightbox} download="image.png" className="absolute -right-2 top-8 z-10 flex h-8 items-center rounded-full bg-[var(--panel)] px-2 text-xs text-[var(--text)] ring-1 ring-[var(--border-strong)] transition-colors hover:bg-[var(--panel-alt)]">下载</a> : null}
        <button
          type="button"
          aria-label="关闭预览"
          onClick={() => setLightbox(null)}
          className="absolute -right-2 -top-2 z-10 flex h-8 w-8 items-center justify-center rounded-full bg-[var(--panel)] text-[var(--text)] ring-1 ring-[var(--border-strong)] transition-colors hover:bg-[var(--panel-alt)] cursor-pointer"
        >
          <IconClose size={16} />
        </button>
        {lightbox && <img src={lightbox} alt="preview" className="max-h-[calc(100vh-48px)] max-w-[calc(100vw-48px)] rounded-xl" />}
      </Dialog>

    </div>
  );
}

function AssistantMetricsBar({ item, fullText, onRegenerate, thread }: { item: ThreadItemRecord; fullText?: string; onRegenerate?: () => Promise<void>; thread?: ThreadRecord }) {
  const [copied, setCopied] = useState(false);
  const metrics = item.data.metrics as AssistantTurnMetrics | undefined;
  const text = fullText || String(item.data.text ?? "");
  const rate = metrics?.tokens_per_sec !== undefined ? `${metrics.estimated_rate ? "~" : ""}${metrics.tokens_per_sec.toFixed(1)} tok/s` : undefined;
  const output = metrics?.output_tokens !== undefined ? `${formatTokenCount(metrics.output_tokens)} tok` : undefined;
  const duration = metrics ? formatSmartDuration(metrics.duration_ms) : undefined;
  const summary = metrics ? [metrics.model, output, rate, duration].filter(Boolean).join(" · ") : "";
  const tooltip = metrics ? [
    metrics.ttft_ms !== undefined ? `首字响应 TTFT ${formatSmartDuration(metrics.ttft_ms, { subsecond: true })}` : undefined,
    `输入/输出 token ${metrics.input_tokens !== undefined ? formatTokenCount(metrics.input_tokens) : "?"} / ${metrics.output_tokens !== undefined ? formatTokenCount(metrics.output_tokens) : "?"}`,
    metrics.cost_usd !== undefined && metrics.cost_usd > 0 ? `费用 $${metrics.cost_usd.toFixed(4)}` : undefined,
  ].filter(Boolean).join(" · ") : undefined;

  function copyText() {
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  }

  return (
    <div className="mt-3 flex h-8 items-center justify-between gap-2 border-t border-[var(--border)]/50 pt-2">
      <Tooltip content={tooltip}>
        <span tabIndex={0} className="min-w-0 truncate text-2xs font-mono tabular-nums text-[var(--muted)]">{summary}</span>
      </Tooltip>
      <span className="flex shrink-0 items-center gap-1 opacity-65 transition-opacity group-hover/assistant:opacity-100 focus-within:opacity-100">
        {thread && !isTurnActive(thread) ? (
          <Tooltip content="从本轮分叉新会话">
            <button
              type="button"
              onClick={() => void forkThread({ thread_id: thread.id, up_to_seq: item.seq }).then(() => pushToast("已分叉新会话", "ok")).catch((err: unknown) => pushToast(err instanceof Error ? err.message : "分叉失败", "err"))}
              className="flex h-6 items-center gap-1 rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <IconBranch size={12} />
              <span>分叉</span>
            </button>
          </Tooltip>
        ) : null}
        {onRegenerate ? (
          <Tooltip content="重新生成本轮回复">
            <button
              type="button"
              onClick={() => void onRegenerate().catch((err: unknown) => pushToast(err instanceof Error ? err.message : "重新生成失败", "err"))}
              className="flex h-6 items-center gap-1 rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <IconRefresh size={12} />
              <span>重新生成</span>
            </button>
          </Tooltip>
        ) : null}
        <Tooltip content="复制完整回复 Markdown">
          <button
            type="button"
            onClick={copyText}
            className="flex h-6 items-center gap-1 rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            {copied ? <IconCheck size={12} className="text-[var(--ok)]" /> : <IconCopy size={12} />}
            <span>{copied ? "已复制" : "复制全文"}</span>
          </button>
        </Tooltip>
      </span>
    </div>
  );
}

function TranscriptRow({
  item,
  threadId,
  thread,
  pendingQueue,
  isLastTurn = false,
  isFresh = false,
  onPreviewImage,
  onOpenSandbox,
  fullText,
  onRegenerate,
  onEditUserMessage,
  onRetry,
}: {
  item: ThreadItemRecord;
  threadId?: string;
  thread?: ThreadRecord;
  pendingQueue?: PendingApprovalQueue;
  isLastTurn?: boolean;
  isFresh?: boolean;
  onPreviewImage: (url: string) => void;
  onOpenSandbox?: OpenSandboxHandler;
  fullText?: string;
  onRegenerate?: () => Promise<void>;
  onEditUserMessage?: (body: string, files: string[]) => void;
  onRetry?: () => Promise<void>;
}) {
  const [actionError, setActionError] = useState<string | null>(null);
  const [expandedUser, setExpandedUser] = useState(false);
  const [expandedSnippetIds, setExpandedSnippetIds] = useState<Record<string, boolean>>({});
  const [copiedUser, setCopiedUser] = useState(false);
  const [expandedNotice, setExpandedNotice] = useState(false);

  async function runAction(action: () => Promise<void>) {
    setActionError(null);
    try {
      await action();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  if (item.kind === "user") {
    const rawText = String(item.data.text ?? "");
    const { files, body } = parseUserMessageText(rawText);
    const { text: userText, snippets: pastedSnippets } = parsePastedContentBlocks(body);
    const images = (Array.isArray(item.data.images) ? item.data.images : []) as ImageAttachment[];
    const attachments = (Array.isArray(item.data.attachments) ? item.data.attachments : []) as ContextAttachment[];
    const long = userText.length > 400 || userText.split("\n").length > 10;

    function copyUserMessage() {
      void navigator.clipboard.writeText(formatUserMessageText(stripPastedMarkersForPlainText(body), files)).then(() => {
        setCopiedUser(true);
        window.setTimeout(() => setCopiedUser(false), 1200);
      });
    }

    return (
      <div className="group flex flex-col items-end gap-1">
        <div className="max-w-[82%] rounded-xl rounded-tr-md border border-[var(--border)] bg-[var(--panel-alt)] px-5 py-4 space-y-3">
          {files.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {files.map((file) => (
                <button
                  key={file}
                  type="button"
                  onClick={() => void store.openFilePreview(file)}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--panel)] px-2 py-1 font-mono text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  <IconFile size={12} className="shrink-0 text-[var(--muted)]" />
                  <span className="max-w-56 truncate">{file}</span>
                </button>
              ))}
            </div>
          )}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {attachments.map((attachment) => (
                <button
                  key={attachment.uri}
                  type="button"
                  onClick={() => void openArtifactInInspector(attachment.uri, attachment.name)}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--panel)] px-2 py-1 font-mono text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  {attachment.kind === "git" ? <IconBranch size={12} className="shrink-0 text-[var(--muted)]" /> : attachment.kind === "url" ? <IconGlobe size={12} className="shrink-0 text-[var(--muted)]" /> : <IconFile size={12} className="shrink-0 text-[var(--muted)]" />}
                  <span className="max-w-56 truncate">{attachment.name}</span>
                </button>
              ))}
            </div>
          )}
          {images.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {images.map((img) => {
                const url = artifactRawUrl(img.uri);
                return (
                  <button
                    key={img.uri}
                    type="button"
                    onClick={() => onPreviewImage(url)}
                    className="overflow-hidden rounded-lg border border-[var(--border)] transition-transform duration-140 hover:scale-[1.03] cursor-pointer"
                  >
                    <img src={url} alt={img.name ?? "image"} className="h-20 w-20 object-cover" />
                  </button>
                );
              })}
            </div>
          )}
          {pastedSnippets.length > 0 && (
            <div className="space-y-2">
              <div className="flex flex-wrap gap-2">
                {pastedSnippets.map((snippet) => {
                  const open = Boolean(expandedSnippetIds[snippet.id]);
                  return (
                    <button
                      key={snippet.id}
                      type="button"
                      onClick={() => setExpandedSnippetIds((prev) => ({ ...prev, [snippet.id]: !prev[snippet.id] }))}
                      className="inline-flex items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--panel)] px-2 py-1 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                    >
                      <IconFile size={12} className="shrink-0 text-[var(--muted)]" />
                      <span className="font-medium text-[var(--text)]">{snippet.label}</span>
                      <span className="font-mono text-2xs tabular-nums text-[var(--muted)]">{formatSnippetMeta(snippet.lineCount, snippet.charCount)}</span>
                      <span className="text-xs text-[var(--muted)]">{open ? "收起" : "展开"}</span>
                    </button>
                  );
                })}
              </div>
              {pastedSnippets.filter((snippet) => expandedSnippetIds[snippet.id]).map((snippet) => (
                <pre key={`${snippet.id}-body`} className="max-h-60 overflow-auto rounded-lg border border-[var(--border)] bg-[var(--code-bg)] p-3 font-mono text-2xs leading-5 text-[var(--text-secondary)] whitespace-pre-wrap break-words">{snippet.text}</pre>
              ))}
            </div>
          )}
          {userText && (
            <>
              <div className={long && !expandedUser ? "max-h-56 overflow-hidden relative border-b border-[var(--border)] pb-2" : ""}>
                <div className="whitespace-pre-wrap break-words text-sm leading-6">{userText}</div>
              </div>
              {long && (
                <button
                  type="button"
                  onClick={() => setExpandedUser((value) => !value)}
                  className="flex h-6 items-center text-xs font-medium text-[var(--muted)] transition-colors hover:text-[var(--text)] cursor-pointer"
                >
                  {expandedUser ? "收起" : "展开全文"}
                </button>
              )}
            </>
          )}
        </div>
        <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          <button
            type="button"
            onClick={copyUserMessage}
            className="flex h-6 items-center gap-1 rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            {copiedUser ? <IconCheck size={12} /> : <IconCopy size={12} />}
            <span>{copiedUser ? "已复制" : "复制"}</span>
          </button>
          {onEditUserMessage && (
            <button
              type="button"
              onClick={() => onEditUserMessage?.(body, files)}
              className="flex h-6 items-center gap-1 rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <IconEdit size={12} />
              <span>编辑重发</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  if (item.kind === "assistant" && item.data.actor) {
    return <AssistantReplyCardForItem item={item} threadId={threadId} onOpenFile={openFilePreviewStable} />;
  }

  if (item.kind === "assistant") {
    const metrics = item.data.completed === true ? <AssistantMetricsBar item={item} fullText={fullText} onRegenerate={onRegenerate} thread={thread} /> : null;
    const text = String(item.data.text ?? "");
    const rawImages = (Array.isArray(item.data.images) ? item.data.images : []) as ImageAttachment[];
    const images = rawImages.filter((img) => !text.includes(img.uri) && !text.includes(encodeURIComponent(img.uri)));
    const gallery = <AssistantImageGallery images={images} onPreviewImage={onPreviewImage} />;
    if (item.data.collab) {
      const cardKind = String(item.data.card_kind ?? "");
      const hasCard = cardKind === "plan" || cardKind === "review" || cardKind === "delivery";
      return (
        <div id={`collab-item-${item.seq}`} className={`min-w-0 max-w-full scroll-mt-12 space-y-2${isLastTurn ? "" : " cv-auto"}`}>
          <Suspense fallback={null}>
            <CollabRoleBadge item={item} />
            {hasCard ? <CollabCard item={item} thread={thread} anchorPrefix={`turn-${item.seq}`} /> : null}
          </Suspense>
          {gallery}
          {!hasCard ? <MarkdownView text={String(item.data.text ?? "")} anchorPrefix={`turn-${item.seq}`} autoCollapseCode={!isFresh} onOpenFile={openFilePreviewStable} threadId={threadId} onPreviewImage={onPreviewImage} onOpenSandbox={onOpenSandbox} /> : null}
          {metrics}
        </div>
      );
    }
    const snapshot = item.data.turn_snapshot && typeof item.data.turn_snapshot === "object"
      ? item.data.turn_snapshot as TurnSnapshotSummary
      : null;
    return (
      <div className={`group/assistant min-w-0 max-w-full${isLastTurn ? "" : " cv-auto"}`}>
        {gallery}
        <MarkdownView text={String(item.data.text ?? "")} anchorPrefix={`turn-${item.seq}`} autoCollapseCode={!isFresh} onOpenFile={openFilePreviewStable} threadId={threadId} onPreviewImage={onPreviewImage} onOpenSandbox={onOpenSandbox} />
        {snapshot && snapshot.files?.length > 0 ? <TurnSnapshotBar snapshot={snapshot} threadId={threadId} /> : null}
        {metrics}
      </div>
    );
  }

  if (item.kind === "approval") {
    const kind = String(item.data.kind ?? "permission");
    const queuedCount = pendingQueue && item.seq === pendingQueue.activeSeq ? pendingQueue.queuedCount : 0;
    const queuedAllQuestions = pendingQueue && item.seq === pendingQueue.activeSeq ? pendingQueue.queuedAllQuestions : false;
    if (kind === "question") {
      return (
        <Suspense fallback={null}>
          <QuestionCard item={item} queuedCount={queuedCount} queuedAllQuestions={queuedAllQuestions} />
        </Suspense>
      );
    }
    return (
      <Suspense fallback={null}>
        <ApprovalCard item={item} threadId={threadId} thread={thread} queuedCount={queuedCount} />
      </Suspense>
    );
  }

  return (
    <NoticeRow
      item={item}
      thread={thread}
      expandedNotice={expandedNotice}
      onToggleExpanded={() => setExpandedNotice((v) => !v)}
      actionError={actionError}
      setActionError={setActionError}
      runAction={runAction}
      onRetry={onRetry}
    />
  );
}
