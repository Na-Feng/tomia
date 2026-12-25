import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type RefObject } from "react";
import { resolveShikiLang, type ShikiToken } from "./shikiLangs.js";
import type { ShikiWorkerRequest, ShikiWorkerResponse } from "./shikiWorker.js";

export { resolveShikiLang, type ShikiToken };

async function runFallbackHighlight(code: string, lang: string): Promise<ShikiToken[][] | null> {
  const { highlightCodeCore } = await import("./shikiCore.js");
  return highlightCodeCore(code, lang);
}

const subscribersByKey = new Map<string, Set<() => void>>();
const cache = new Map<string, { lines: ShikiToken[][] | null }>();
const pending = new Map<string, Promise<ShikiToken[][] | null>>();

let worker: Worker | null = null;
let workerDisabled = false;
let nextWorkerReqId = 1;
const workerPending = new Map<number, { resolve: (lines: ShikiToken[][] | null) => void; code: string; lang: string }>();

function disableWorkerAndFallback(): void {
  workerDisabled = true;
  if (worker) {
    try { worker.terminate(); } catch { /* ignore */ }
    worker = null;
  }
  const inflight = Array.from(workerPending.values());
  workerPending.clear();
  for (const job of inflight) {
    void runFallbackHighlight(job.code, job.lang).then(job.resolve, () => job.resolve(null));
  }
}

function getShikiWorker(): Worker | null {
  if (workerDisabled || typeof Worker === "undefined") return null;
  if (worker) return worker;
  try {
    const instance = new Worker(new URL("./shikiWorker.ts", import.meta.url), { type: "module" });
    instance.addEventListener("message", (event: MessageEvent<ShikiWorkerResponse>) => {
      const data = event.data;
      if (!data || typeof data.id !== "number") return;
      const entry = workerPending.get(data.id);
      if (!entry) return;
      workerPending.delete(data.id);
      entry.resolve(data.lines);
    });
    instance.addEventListener("error", () => disableWorkerAndFallback());
    instance.addEventListener("messageerror", () => disableWorkerAndFallback());
    worker = instance;
    return worker;
  } catch {
    workerDisabled = true;
    return null;
  }
}

function notifyKey(key: string): void {
  const subs = subscribersByKey.get(key);
  if (!subs) return;
  for (const subscriber of subs) subscriber();
}

function subscribeKey(key: string | null, callback: () => void): () => void {
  if (!key) return () => undefined;
  let subs = subscribersByKey.get(key);
  if (!subs) { subs = new Set(); subscribersByKey.set(key, subs); }
  subs.add(callback);
  return () => {
    subs?.delete(callback);
    if (subs?.size === 0) subscribersByKey.delete(key);
  };
}

function cacheKey(lang: string, code: string): string {
  return `${lang}\0${code}`;
}

function cacheGet(key: string): { lines: ShikiToken[][] | null } | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function cacheSet(key: string, lines: ShikiToken[][] | null): void {
  if (cache.size >= 500) cache.delete(cache.keys().next().value!);
  cache.set(key, { lines });
}

export async function highlightWithShikiAsync(code: string, lang: string): Promise<ShikiToken[][] | null> {
  const resolved = resolveShikiLang(lang);
  if (!resolved || code.length > 80_000) return null;
  const shikiWorker = getShikiWorker();
  if (!shikiWorker) return runFallbackHighlight(code, resolved);
  return new Promise<ShikiToken[][] | null>((resolve) => {
    const id = nextWorkerReqId++;
    workerPending.set(id, { resolve, code, lang: resolved });
    try {
      const req: ShikiWorkerRequest = { id, code, lang: resolved };
      shikiWorker.postMessage(req);
    } catch {
      disableWorkerAndFallback();
    }
  });
}

function requestHighlight(code: string, lang: string): Promise<ShikiToken[][] | null> {
  const key = cacheKey(lang, code);
  const existing = pending.get(key);
  if (existing) return existing;
  const task = highlightWithShikiAsync(code, lang).then((lines) => {
    cacheSet(key, lines);
    pending.delete(key);
    notifyKey(key);
    return lines;
  }).catch(() => {
    cacheSet(key, null);
    pending.delete(key);
    notifyKey(key);
    return null;
  });
  pending.set(key, task);
  return task;
}

let viewportObserver: IntersectionObserver | null = null;
const viewportCallbacks = new WeakMap<Element, () => void>();

function getViewportObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === "undefined") return null;
  viewportObserver ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const cb = viewportCallbacks.get(entry.target);
        viewportCallbacks.delete(entry.target);
        viewportObserver?.unobserve(entry.target);
        cb?.();
      }
    },
    { rootMargin: "300px 0px" },
  );
  return viewportObserver;
}

export function useNearViewport(ref: RefObject<Element | null>, enabled = true): boolean {
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (!enabled || seen) return;
    const el = ref.current;
    const observer = getViewportObserver();
    if (!el || !observer) {
      setSeen(true);
      return;
    }
    viewportCallbacks.set(el, () => setSeen(true));
    observer.observe(el);
    return () => {
      viewportCallbacks.delete(el);
      observer.unobserve(el);
    };
  }, [ref, enabled, seen]);
  return enabled ? seen : false;
}

export function useShikiLines(code: string, lang: string, disabled?: boolean, defer?: boolean): ShikiToken[][] | null {
  const resolved = !disabled && code.length <= 80_000 ? resolveShikiLang(lang) : null;
  const key = resolved ? cacheKey(resolved, code) : null;
  const subscribe = useCallback((cb: () => void) => subscribeKey(key, cb), [key]);
  const getSnap = useCallback(() => (key ? cache.get(key)?.lines ?? null : null), [key]);
  const lines = useSyncExternalStore(subscribe, getSnap, getSnap);
  return useMemo(() => {
    if (!key || !resolved) return null;
    const hit = cacheGet(key);
    if (hit) return hit.lines;
    if (!defer) void requestHighlight(code, resolved);
    return lines;
  }, [code, resolved, key, lines, defer]);
}
