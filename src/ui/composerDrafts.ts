import type { ContextAttachment } from "../types.js";
import type { PastedSnippet } from "./pasteUtils.js";

export interface ComposerDraftEntry {
  text: string;
  attachedFiles: string[];
  contextAttachments: ContextAttachment[];
  pastedSnippets?: PastedSnippet[];
}

const DRAFT_STORAGE_KEY = "tomia.composerDrafts.v1";
const HISTORY_STORAGE_KEY = "tomia.promptHistory.v1";
const MAX_DRAFTS = 40;
const MAX_HISTORY = 50;

const EMPTY_DRAFT: ComposerDraftEntry = { text: "", attachedFiles: [], contextAttachments: [], pastedSnippets: [] };
const memoryDrafts = new Map<string, ComposerDraftEntry>();
let loadedFromSession = false;

function readSessionDrafts(): void {
  if (loadedFromSession || typeof sessionStorage === "undefined") return;
  loadedFromSession = true;
  try {
    const raw = sessionStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, Partial<ComposerDraftEntry>>;
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object") continue;
      const pastedSnippets = Array.isArray(value.pastedSnippets) ? value.pastedSnippets as PastedSnippet[] : [];
      memoryDrafts.set(key, {
        text: typeof value.text === "string" ? value.text : "",
        attachedFiles: Array.isArray(value.attachedFiles) ? value.attachedFiles.filter((f): f is string => typeof f === "string") : [],
        contextAttachments: Array.isArray(value.contextAttachments) ? value.contextAttachments as ContextAttachment[] : [],
        ...(pastedSnippets.length > 0 ? { pastedSnippets } : {}),
      });
    }
  } catch { /* ignore */ }
}

function flushSessionDrafts(): void {
  if (typeof sessionStorage === "undefined") return;
  try {
    const obj: Record<string, ComposerDraftEntry> = {};
    for (const [key, value] of memoryDrafts.entries()) obj[key] = value;
    sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(obj));
  } catch { /* ignore */ }
}

export function draftKey(threadId: string | null | undefined): string {
  return threadId || "__draft__";
}

export function loadThreadDraft(key: string): ComposerDraftEntry {
  readSessionDrafts();
  const hit = memoryDrafts.get(key);
  if (!hit) return { text: "", attachedFiles: [], contextAttachments: [] };
  return {
    text: hit.text,
    attachedFiles: [...hit.attachedFiles],
    contextAttachments: [...hit.contextAttachments],
    ...(hit.pastedSnippets?.length ? { pastedSnippets: [...hit.pastedSnippets] } : {}),
  };
}

export function saveThreadDraft(key: string, entry: ComposerDraftEntry): void {
  readSessionDrafts();
  const snippets = entry.pastedSnippets ?? [];
  const empty = !entry.text && entry.attachedFiles.length === 0 && entry.contextAttachments.length === 0 && snippets.length === 0;
  if (empty) {
    if (memoryDrafts.delete(key)) flushSessionDrafts();
    return;
  }
  memoryDrafts.delete(key);
  memoryDrafts.set(key, {
    text: entry.text,
    attachedFiles: [...entry.attachedFiles],
    contextAttachments: [...entry.contextAttachments],
    ...(snippets.length > 0 ? { pastedSnippets: [...snippets] } : {}),
  });
  while (memoryDrafts.size > MAX_DRAFTS) {
    const oldest = memoryDrafts.keys().next().value;
    if (oldest === undefined) break;
    memoryDrafts.delete(oldest);
  }
  flushSessionDrafts();
}

export function clearThreadDraft(key: string): void {
  saveThreadDraft(key, EMPTY_DRAFT);
}

export function resetDraftMemoryForTest(): void {
  memoryDrafts.clear();
  loadedFromSession = false;
}

export function loadPromptHistory(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(-MAX_HISTORY) : [];
  } catch {
    return [];
  }
}

export function appendPromptHistory(history: string[], prompt: string): string[] {
  const trimmed = prompt.trim();
  if (!trimmed) return history;
  if (history[history.length - 1] === trimmed) return history;
  return [...history, trimmed].slice(-MAX_HISTORY);
}

export function recordPromptHistory(prompt: string): string[] {
  const next = appendPromptHistory(loadPromptHistory(), prompt);
  if (typeof localStorage !== "undefined") {
    try { localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  }
  return next;
}

export interface PromptHistoryStep {
  cursor: number;
  text: string;
  stashed: string;
  changed: boolean;
}

export function stepPromptHistory(
  history: string[],
  cursor: number,
  currentText: string,
  stashedDraft: string,
  direction: "prev" | "next",
): PromptHistoryStep {
  if (history.length === 0) return { cursor, text: currentText, stashed: stashedDraft, changed: false };
  if (direction === "prev") {
    const nextStashed = cursor === -1 ? currentText : stashedDraft;
    const nextCursor = cursor === -1 ? history.length - 1 : Math.max(0, cursor - 1);
    if (nextCursor === cursor) return { cursor, text: currentText, stashed: nextStashed, changed: false };
    return { cursor: nextCursor, text: history[nextCursor] ?? currentText, stashed: nextStashed, changed: true };
  }
  if (cursor === -1) return { cursor: -1, text: currentText, stashed: stashedDraft, changed: false };
  if (cursor >= history.length - 1) {
    return { cursor: -1, text: stashedDraft, stashed: "", changed: true };
  }
  const nextCursor = cursor + 1;
  return { cursor: nextCursor, text: history[nextCursor] ?? stashedDraft, stashed: stashedDraft, changed: true };
}
