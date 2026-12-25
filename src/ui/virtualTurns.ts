import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { TurnSection } from "./outline.js";

export const VIRTUALIZE_TURN_THRESHOLD = 14;
export const VIRTUAL_OVERSCAN_PX = 1200;

export interface TurnLayout {
  offsets: number[];
  heights: number[];
  totalHeight: number;
}

export interface VirtualWindow {
  virtualized: boolean;
  startIndex: number;
  endIndex: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
}

export function turnMeasureKey(seq: number, collapsed: boolean): string {
  return `${seq}:${collapsed ? 1 : 0}`;
}

export function estimateTurnHeight(turn: TurnSection, collapsed: boolean): number {
  if (collapsed) return 96;
  const userText = String(turn.userItem.data.text ?? "");
  let height = 120 + Math.min(240, Math.ceil(userText.length / 45) * 24);
  let traceItems = 0;
  for (const item of turn.bodyItems) {
    if (item.kind === "assistant") {
      const text = String(item.data.text ?? "");
      height += Math.min(1800, 72 + Math.ceil(text.length / 42) * 24);
    } else if (item.kind === "tool" || item.kind === "thinking") {
      traceItems += 1;
    } else {
      height += 88;
    }
  }
  if (traceItems > 0) height += 44 + Math.min(120, traceItems * 6);
  return Math.max(120, Math.min(2400, Math.round(height)));
}

export function buildTurnLayout(
  turns: readonly TurnSection[],
  measured: ReadonlyMap<string, number>,
  collapsed: ReadonlySet<number>,
): TurnLayout {
  const count = turns.length;
  const offsets = new Array<number>(count);
  const heights = new Array<number>(count);
  let total = 0;
  for (let i = 0; i < count; i++) {
    const turn = turns[i]!;
    const isCollapsed = collapsed.has(turn.seq);
    const key = turnMeasureKey(turn.seq, isCollapsed);
    const h = measured.get(key) ?? estimateTurnHeight(turn, isCollapsed);
    offsets[i] = total;
    heights[i] = h;
    total += h;
  }
  return { offsets, heights, totalHeight: total };
}

function findFirstVisibleIndex(offsets: readonly number[], heights: readonly number[], targetY: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! + heights[mid]! < targetY) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function computeVirtualWindow(params: {
  layout: TurnLayout;
  scrollTop: number;
  viewportHeight: number;
  overscanPx?: number;
  threshold?: number;
}): VirtualWindow {
  const { layout, scrollTop, viewportHeight } = params;
  const count = layout.offsets.length;
  const threshold = params.threshold ?? VIRTUALIZE_TURN_THRESHOLD;
  if (count === 0) {
    return { virtualized: false, startIndex: 0, endIndex: -1, topSpacerPx: 0, bottomSpacerPx: 0 };
  }
  if (count < threshold) {
    return { virtualized: false, startIndex: 0, endIndex: count - 1, topSpacerPx: 0, bottomSpacerPx: 0 };
  }
  const overscan = params.overscanPx ?? VIRTUAL_OVERSCAN_PX;
  const safeViewport = viewportHeight > 0 ? viewportHeight : 900;
  const maxScroll = Math.max(0, layout.totalHeight - safeViewport);
  const clampedTop = Number.isFinite(scrollTop) ? Math.min(Math.max(0, scrollTop), maxScroll) : maxScroll;
  const minY = Math.max(0, clampedTop - overscan);
  const maxY = clampedTop + safeViewport + overscan;
  const startIndex = findFirstVisibleIndex(layout.offsets, layout.heights, minY);
  let endIndex = startIndex;
  while (endIndex + 1 < count && layout.offsets[endIndex + 1]! <= maxY) {
    endIndex += 1;
  }
  const topSpacerPx = startIndex > 0 ? layout.offsets[startIndex]! : 0;
  const renderedBottom = layout.offsets[endIndex]! + layout.heights[endIndex]!;
  const bottomSpacerPx = endIndex < count - 1 ? Math.max(0, layout.totalHeight - renderedBottom) : 0;
  return { virtualized: true, startIndex, endIndex, topSpacerPx, bottomSpacerPx };
}

export interface ConversationVirtualizer {
  window: VirtualWindow;
  layout: TurnLayout;
  turnsWrapperRef: RefObject<HTMLDivElement | null>;
  measureTurn: (index: number, key: string, el: HTMLElement | null) => void;
  handleScroll: (scrollTop: number, viewportHeight: number) => void;
  scrollToTurnIndex: (index: number) => void;
  scrollToBottom: () => void;
}

export function useConversationVirtualizer(options: {
  threadId: string | undefined;
  turns: readonly TurnSection[];
  collapsedTurns: ReadonlySet<number>;
  initialScrollTop?: number;
  scrollRef: RefObject<HTMLDivElement | null>;
  autoFollowRef: RefObject<boolean>;
}): ConversationVirtualizer {
  const { threadId, turns, collapsedTurns, initialScrollTop, scrollRef, autoFollowRef } = options;
  const turnsWrapperRef = useRef<HTMLDivElement | null>(null);
  const measuredRef = useRef<Map<string, number>>(new Map());
  const observedElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const prevThreadIdRef = useRef<string | undefined>(threadId);
  const [measureVersion, setMeasureVersion] = useState(0);
  const [viewportState, setViewportState] = useState(() => ({
    scrollTop: initialScrollTop ?? Number.POSITIVE_INFINITY,
    viewportHeight: 900,
  }));

  if (prevThreadIdRef.current !== threadId) {
    prevThreadIdRef.current = threadId;
    measuredRef.current.clear();
    for (const el of observedElsRef.current.values()) resizeObserverRef.current?.unobserve(el);
    observedElsRef.current.clear();
    setViewportState({
      scrollTop: initialScrollTop ?? Number.POSITIVE_INFINITY,
      viewportHeight: scrollRef.current?.clientHeight || 900,
    });
  }

  const layout = useMemo(
    () => buildTurnLayout(turns, measuredRef.current, collapsedTurns),
    [turns, collapsedTurns, measureVersion],
  );
  // Keep latest layout accessible inside ResizeObserver without recreating observer.
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const win = useMemo(
    () => computeVirtualWindow({ layout, scrollTop: viewportState.scrollTop, viewportHeight: viewportState.viewportHeight }),
    [layout, viewportState.scrollTop, viewportState.viewportHeight],
  );
  const winRef = useRef(win);
  winRef.current = win;

  const nodeMetaRef = useRef<WeakMap<Element, { index: number; key: string }>>(new WeakMap());
  const measureFrameRef = useRef<number | null>(null);

  const scheduleMeasureCommit = useCallback(() => {
    if (measureFrameRef.current !== null) return;
    measureFrameRef.current = window.requestAnimationFrame(() => {
      measureFrameRef.current = null;
      setMeasureVersion((v) => v + 1);
    });
  }, []);

  const getTurnsTopOffset = useCallback((): number => {
    return turnsWrapperRef.current?.offsetTop ?? 0;
  }, []);

  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      let changed = false;
      let scrollAdjust = 0;
      const scrollEl = scrollRef.current;
      const curLayout = layoutRef.current;
      const turnsTop = turnsWrapperRef.current?.offsetTop ?? 0;
      for (const entry of entries) {
        const meta = nodeMetaRef.current.get(entry.target);
        if (!meta) continue;
        const boxHeight = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
        const nextHeight = Math.round(boxHeight);
        if (nextHeight <= 0) continue;
        const prevHeight = measuredRef.current.get(meta.key) ?? curLayout.heights[meta.index] ?? nextHeight;
        if (Math.abs(nextHeight - prevHeight) < 1) continue;
        measuredRef.current.set(meta.key, nextHeight);
        changed = true;
        if (scrollEl && !autoFollowRef.current && winRef.current.virtualized) {
          const itemBottom = turnsTop + (curLayout.offsets[meta.index] ?? 0) + prevHeight;
          if (itemBottom <= scrollEl.scrollTop + 2) {
            scrollAdjust += nextHeight - prevHeight;
          }
        }
      }
      if (scrollAdjust !== 0 && scrollEl && !autoFollowRef.current) {
        scrollEl.scrollTop += scrollAdjust;
      }
      if (changed) scheduleMeasureCommit();
    });
    resizeObserverRef.current = ro;
    for (const el of observedElsRef.current.values()) ro.observe(el);
    return () => {
      ro.disconnect();
      resizeObserverRef.current = null;
      if (measureFrameRef.current !== null) {
        window.cancelAnimationFrame(measureFrameRef.current);
        measureFrameRef.current = null;
      }
    };
  }, [scrollRef, autoFollowRef, scheduleMeasureCommit]);

  const measureTurn = useCallback((index: number, key: string, el: HTMLElement | null) => {
    const prev = observedElsRef.current.get(key);
    if (prev && prev !== el) {
      resizeObserverRef.current?.unobserve(prev);
      observedElsRef.current.delete(key);
    }
    if (!el) return;
    nodeMetaRef.current.set(el, { index, key });
    if (prev !== el) {
      observedElsRef.current.set(key, el);
      resizeObserverRef.current?.observe(el);
    }
  }, []);

  const handleScroll = useCallback((scrollTop: number, viewportHeight: number) => {
    const curLayout = layoutRef.current;
    const rawRelTop = Math.max(0, scrollTop - getTurnsTopOffset());
    const maxScroll = Math.max(0, curLayout.totalHeight - (viewportHeight || 900));
    const relTop = autoFollowRef.current && rawRelTop >= maxScroll - 40 ? Number.POSITIVE_INFINITY : rawRelTop;
    const nextWin = computeVirtualWindow({ layout: curLayout, scrollTop: relTop, viewportHeight });
    const cur = winRef.current;
    if (
      nextWin.virtualized !== cur.virtualized ||
      nextWin.startIndex !== cur.startIndex ||
      nextWin.endIndex !== cur.endIndex ||
      Math.abs(viewportHeight - viewportState.viewportHeight) > 40
    ) {
      setViewportState({ scrollTop: relTop, viewportHeight });
    }
  }, [autoFollowRef, getTurnsTopOffset, viewportState.viewportHeight]);

  const scrollToTurnIndex = useCallback((index: number) => {
    const curLayout = layoutRef.current;
    const offset = curLayout.offsets[index];
    if (offset === undefined) return;
    const scrollEl = scrollRef.current;
    const vh = scrollEl?.clientHeight || 900;
    const turnsTop = getTurnsTopOffset();
    setViewportState({ scrollTop: offset, viewportHeight: vh });
    if (scrollEl) scrollEl.scrollTop = turnsTop + offset;
  }, [getTurnsTopOffset, scrollRef]);

  const scrollToBottom = useCallback(() => {
    const scrollEl = scrollRef.current;
    const vh = scrollEl?.clientHeight || 900;
    setViewportState({ scrollTop: Number.POSITIVE_INFINITY, viewportHeight: vh });
  }, [scrollRef]);

  return { window: win, layout, turnsWrapperRef, measureTurn, handleScroll, scrollToTurnIndex, scrollToBottom };
}
