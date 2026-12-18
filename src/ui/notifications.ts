import { useSyncExternalStore } from "react";
import type { EventRecord } from "../types.js";
import type { DesktopAttentionLevel, DesktopFocusTarget, DesktopNotifyPayload, TomiaDesktopBridge } from "./desktop.js";

function desktopBridge(): TomiaDesktopBridge | undefined {
  return (globalThis as { tomiaDesktop?: TomiaDesktopBridge }).tomiaDesktop;
}

export type NotificationEventKind = "turn_complete" | "approval" | "question" | "error" | "pipeline";
export type NotificationWhen = "always" | "unfocused" | "hidden";
export type NotificationTone = "none" | "chime" | "ding" | "blip" | "pop" | "alert" | "descend";
export type WindowAttentionLevel = "off" | "informational" | "critical";
export type WebNotificationPermission = "granted" | "denied" | "default" | "unsupported";

export interface NotificationSettings {
  desktop: {
    enabled: boolean;
    when: NotificationWhen;
    hideBody: boolean;
    events: Record<NotificationEventKind, boolean>;
  };
  sound: {
    enabled: boolean;
    volume: number;
    onlyWhenUnfocused: boolean;
    tones: Record<NotificationEventKind, NotificationTone>;
  };
  attention: {
    enabled: boolean;
    badgeEnabled: boolean;
    levels: Record<NotificationEventKind, WindowAttentionLevel>;
  };
}

export interface NotificationEventContext {
  threadTitle?: string;
  taskTitle?: string;
}

export interface ClassifiedNotification {
  kind: NotificationEventKind;
  payload: DesktopNotifyPayload;
}

export const NOTIFICATION_EVENT_KINDS: readonly NotificationEventKind[] = [
  "turn_complete",
  "approval",
  "question",
  "error",
  "pipeline",
];

export const NOTIFICATION_TONES: readonly NotificationTone[] = [
  "none",
  "chime",
  "ding",
  "blip",
  "pop",
  "alert",
  "descend",
];

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  desktop: {
    enabled: true,
    when: "unfocused",
    hideBody: false,
    events: {
      turn_complete: true,
      approval: true,
      question: true,
      error: true,
      pipeline: true,
    },
  },
  sound: {
    enabled: true,
    volume: 0.5,
    onlyWhenUnfocused: true,
    tones: {
      turn_complete: "chime",
      approval: "alert",
      question: "ding",
      error: "descend",
      pipeline: "chime",
    },
  },
  attention: {
    enabled: true,
    badgeEnabled: true,
    levels: {
      turn_complete: "informational",
      approval: "critical",
      question: "critical",
      error: "informational",
      pipeline: "informational",
    },
  },
};

const STORAGE_KEY = "tomia.notifications.v1";
const CHANGE_EVENT = "tomia:notifications-changed";
const WHEN_VALUES = new Set<NotificationWhen>(["always", "unfocused", "hidden"]);
const TONE_VALUES = new Set<NotificationTone>(NOTIFICATION_TONES);
const ATTENTION_VALUES = new Set<WindowAttentionLevel>(["off", "informational", "critical"]);

let cachedSettings: NotificationSettings | null = null;
const settingsListeners = new Set<() => void>();
let storageBound = false;

export function parseNotificationSettings(raw: unknown): NotificationSettings {
  const base = cloneDefaultSettings();
  if (!raw || typeof raw !== "object") return base;
  const record = raw as Record<string, unknown>;
  if (record.desktop && typeof record.desktop === "object") {
    const d = record.desktop as Record<string, unknown>;
    if (typeof d.enabled === "boolean") base.desktop.enabled = d.enabled;
    if (typeof d.when === "string" && WHEN_VALUES.has(d.when as NotificationWhen)) base.desktop.when = d.when as NotificationWhen;
    if (typeof d.hideBody === "boolean") base.desktop.hideBody = d.hideBody;
    if (d.events && typeof d.events === "object") {
      const ev = d.events as Record<string, unknown>;
      for (const kind of NOTIFICATION_EVENT_KINDS) {
        if (typeof ev[kind] === "boolean") base.desktop.events[kind] = ev[kind] as boolean;
      }
    }
  }
  if (record.sound && typeof record.sound === "object") {
    const s = record.sound as Record<string, unknown>;
    if (typeof s.enabled === "boolean") base.sound.enabled = s.enabled;
    if (typeof s.volume === "number" && Number.isFinite(s.volume)) base.sound.volume = Math.min(1, Math.max(0, s.volume));
    if (typeof s.onlyWhenUnfocused === "boolean") base.sound.onlyWhenUnfocused = s.onlyWhenUnfocused;
    if (s.tones && typeof s.tones === "object") {
      const tones = s.tones as Record<string, unknown>;
      for (const kind of NOTIFICATION_EVENT_KINDS) {
        if (typeof tones[kind] === "string" && TONE_VALUES.has(tones[kind] as NotificationTone)) {
          base.sound.tones[kind] = tones[kind] as NotificationTone;
        }
      }
    }
  }
  if (record.attention && typeof record.attention === "object") {
    const a = record.attention as Record<string, unknown>;
    if (typeof a.enabled === "boolean") base.attention.enabled = a.enabled;
    if (typeof a.badgeEnabled === "boolean") base.attention.badgeEnabled = a.badgeEnabled;
    if (a.levels && typeof a.levels === "object") {
      const levels = a.levels as Record<string, unknown>;
      for (const kind of NOTIFICATION_EVENT_KINDS) {
        if (typeof levels[kind] === "string" && ATTENTION_VALUES.has(levels[kind] as WindowAttentionLevel)) {
          base.attention.levels[kind] = levels[kind] as WindowAttentionLevel;
        }
      }
    }
  }
  return base;
}

function cloneDefaultSettings(): NotificationSettings {
  return {
    desktop: { ...DEFAULT_NOTIFICATION_SETTINGS.desktop, events: { ...DEFAULT_NOTIFICATION_SETTINGS.desktop.events } },
    sound: { ...DEFAULT_NOTIFICATION_SETTINGS.sound, tones: { ...DEFAULT_NOTIFICATION_SETTINGS.sound.tones } },
    attention: { ...DEFAULT_NOTIFICATION_SETTINGS.attention, levels: { ...DEFAULT_NOTIFICATION_SETTINGS.attention.levels } },
  };
}

function ensureStorageBound(): void {
  if (storageBound || typeof window === "undefined") return;
  storageBound = true;
  const onChange = () => {
    cachedSettings = null;
    for (const listener of settingsListeners) listener();
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", (e) => {
    if (!e.key || e.key === STORAGE_KEY) onChange();
  });
}

export function loadNotificationSettings(): NotificationSettings {
  ensureStorageBound();
  if (cachedSettings) return cachedSettings;
  if (typeof localStorage === "undefined") {
    cachedSettings = cloneDefaultSettings();
    return cachedSettings;
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    cachedSettings = raw ? parseNotificationSettings(JSON.parse(raw)) : cloneDefaultSettings();
  } catch {
    cachedSettings = cloneDefaultSettings();
  }
  return cachedSettings;
}

export function saveNotificationSettings(next: NotificationSettings): void {
  const sanitized = parseNotificationSettings(next);
  cachedSettings = sanitized;
  if (typeof localStorage !== "undefined") {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(sanitized)); } catch { /* ignore quota errors */ }
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
  } else {
    for (const listener of settingsListeners) listener();
  }
}

export function subscribeNotificationSettings(listener: () => void): () => void {
  ensureStorageBound();
  settingsListeners.add(listener);
  return () => { settingsListeners.delete(listener); };
}

export function useNotificationSettings(): NotificationSettings {
  return useSyncExternalStore(subscribeNotificationSettings, loadNotificationSettings, () => DEFAULT_NOTIFICATION_SETTINGS);
}

export function classifyNotificationEvent(event: EventRecord, context: NotificationEventContext = {}): ClassifiedNotification | undefined {
  const threadId = typeof event.payload.thread_id === "string" ? event.payload.thread_id : undefined;
  const runId = typeof event.payload.run_id === "string" ? event.payload.run_id : event.run_id;
  const taskId = typeof event.payload.task_id === "string" ? event.payload.task_id : event.task_id;
  const title = context.threadTitle || textValue(event.payload.title) || "Tomia 会话";
  const target: DesktopFocusTarget = {
    ...(threadId ? { threadId } : {}),
    ...(runId ? { runId } : {}),
    ...(taskId ? { taskId } : {}),
  };

  if (event.type === "approval.requested" || event.type === "approval.pending") {
    const isQuestion = event.payload.kind === "question";
    const action = approvalAction(event.payload);
    if (isQuestion) {
      return {
        kind: "question",
        payload: {
          title: "Tomia 需要你的回答",
          body: action && action !== "question" ? `${title}：${action}` : `${title} 等待你的回答`,
          ...target,
        },
      };
    }
    return {
      kind: "approval",
      payload: {
        title: "Tomia 需要审批",
        body: action ? `${title}：${action}` : `${title} 等待审批`,
        ...target,
      },
    };
  }
  if (event.type === "thread.idle") {
    if (event.payload.outcome !== "done" || threadId?.startsWith("ptask:")) return undefined;
    return {
      kind: "turn_complete",
      payload: {
        title: "Tomia 回复已完成",
        body: `${title} 已完成回复`,
        ...(threadId ? { threadId } : {}),
      },
    };
  }
  if (event.type === "thread.failed") {
    const error = textValue(event.payload.error) || textValue(event.payload.message);
    return {
      kind: "error",
      payload: {
        title: "Tomia 会话执行失败",
        body: error ? `${title}：${error}` : `${title} 执行失败`,
        ...(threadId ? { threadId } : {}),
      },
    };
  }
  if (event.type === "collab.completed") {
    return {
      kind: "pipeline",
      payload: {
        title: "Tomia Ensemble 已完成",
        body: `${title} 已完成 Ensemble 交付`,
        ...(threadId ? { threadId } : {}),
      },
    };
  }
  if (event.type === "collab.failed" || event.type === "collab.failed_delivery") {
    return {
      kind: "error",
      payload: {
        title: "Tomia Ensemble 失败",
        body: `${title} Ensemble 执行失败`,
        ...(threadId ? { threadId } : {}),
      },
    };
  }
  if (event.type === "task.done") {
    const taskLabel = context.taskTitle || taskId || "流水线任务";
    return {
      kind: "pipeline",
      payload: {
        title: "Tomia 流水线任务已完成",
        body: `${taskLabel} 已完成`,
        ...(runId ? { runId } : {}),
        ...(taskId ? { taskId } : {}),
      },
    };
  }
  if (event.type === "task.failed") {
    const taskLabel = context.taskTitle || taskId || "流水线任务";
    const error = textValue(event.payload.error) || textValue(event.payload.message);
    return {
      kind: "error",
      payload: {
        title: "Tomia 流水线任务失败",
        body: error ? `${taskLabel}：${error}` : `${taskLabel} 执行失败`,
        ...(runId ? { runId } : {}),
        ...(taskId ? { taskId } : {}),
      },
    };
  }
  if (event.type === "run.finished") {
    const status = textValue(event.payload.status);
    const paused = status === "PAUSED";
    return {
      kind: "pipeline",
      payload: {
        title: paused ? "Tomia 流水线已暂停" : "Tomia 流水线已完成",
        body: runId ? `运行 ${runId} ${paused ? "等待人工介入" : "已全部完成"}` : (paused ? "流水线等待人工介入" : "流水线运行已完成"),
        ...(runId ? { runId } : {}),
      },
    };
  }
  return undefined;
}

const PRIVATE_BODY_BY_KIND: Record<NotificationEventKind, string> = {
  turn_complete: "有一条新回复已完成",
  approval: "有一项操作等待你的审批",
  question: "智能体正在等待你的回答",
  error: "执行过程中遇到异常",
  pipeline: "Ensemble 或流水线任务已更新",
};

export function applyPrivacyToPayload(kind: NotificationEventKind, payload: DesktopNotifyPayload, hideBody: boolean): DesktopNotifyPayload {
  if (!hideBody) return payload;
  return { ...payload, body: PRIVATE_BODY_BY_KIND[kind] };
}

export interface WindowVisibilityState {
  hidden: boolean;
  focused: boolean;
}

export function readWindowVisibility(): WindowVisibilityState {
  if (typeof document === "undefined") return { hidden: false, focused: true };
  const hidden = Boolean(document.hidden);
  const focused = !hidden && (typeof document.hasFocus === "function" ? document.hasFocus() : true);
  return { hidden, focused };
}

export function shouldShowDesktopNotification(when: NotificationWhen, visibility: WindowVisibilityState): boolean {
  if (when === "always") return true;
  if (when === "hidden") return visibility.hidden;
  return visibility.hidden || !visibility.focused;
}

export function shouldPlayNotificationSound(onlyWhenUnfocused: boolean, visibility: WindowVisibilityState): boolean {
  return !onlyWhenUnfocused || visibility.hidden || !visibility.focused;
}

export function isThreadFocusedOnScreen(activeThreadId: string | null, activeKind: string, routeView: string, threadId: string, visibility = readWindowVisibility()): boolean {
  return !visibility.hidden && visibility.focused && routeView === "workbench" && activeKind === "thread" && activeThreadId === threadId;
}

// ── Web Audio API 合成提示音 ──

interface ToneStep {
  freq: number;
  at: number;
  duration: number;
  type: OscillatorType;
  level: number;
}

const TONE_RECIPES: Record<Exclude<NotificationTone, "none">, ToneStep[]> = {
  chime: [
    { freq: 880, at: 0, duration: 0.16, type: "sine", level: 1 },
    { freq: 1318.5, at: 0.1, duration: 0.3, type: "sine", level: 0.9 },
  ],
  ding: [
    { freq: 1046.5, at: 0, duration: 0.42, type: "sine", level: 1 },
    { freq: 2093, at: 0, duration: 0.22, type: "sine", level: 0.22 },
  ],
  blip: [
    { freq: 784, at: 0, duration: 0.1, type: "triangle", level: 0.9 },
  ],
  pop: [
    { freq: 660, at: 0, duration: 0.07, type: "sine", level: 0.9 },
  ],
  alert: [
    { freq: 988, at: 0, duration: 0.09, type: "triangle", level: 0.75 },
    { freq: 988, at: 0.14, duration: 0.09, type: "triangle", level: 0.75 },
    { freq: 988, at: 0.28, duration: 0.14, type: "triangle", level: 0.75 },
  ],
  descend: [
    { freq: 587.3, at: 0, duration: 0.16, type: "sine", level: 1 },
    { freq: 392, at: 0.12, duration: 0.34, type: "sine", level: 0.9 },
  ],
};

let audioCtx: AudioContext | null = null;
let audioUnlockCleanup: (() => void) | null = null;
const activeNodes = new Set<{ osc: OscillatorNode; gain: GainNode }>();

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (audioCtx) return audioCtx;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    audioCtx = new Ctor();
  } catch {
    return null;
  }
  return audioCtx;
}

export function bindAudioUnlock(): () => void {
  if (typeof window === "undefined") return () => undefined;
  if (audioUnlockCleanup) return audioUnlockCleanup;
  const unlock = () => {
    if (!loadNotificationSettings().sound.enabled) return;
    const ctx = getAudioContext();
    if (!ctx) return;
    if (ctx.state === "running") {
      cleanup();
      return;
    }
    void ctx.resume().then(() => { if (ctx.state === "running") cleanup(); }).catch(() => undefined);
  };
  const events = ["pointerdown", "keydown", "touchstart"] as const;
  for (const name of events) window.addEventListener(name, unlock, { passive: true });
  const cleanup = () => {
    for (const name of events) window.removeEventListener(name, unlock);
    if (audioUnlockCleanup === cleanup) audioUnlockCleanup = null;
  };
  audioUnlockCleanup = cleanup;
  return cleanup;
}

function playRecipe(ctx: AudioContext, steps: ToneStep[], volume: number): boolean {
  try {
    const now = ctx.currentTime;
    for (const step of steps) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = step.type;
      osc.frequency.value = step.freq;
      const start = now + step.at;
      const end = start + step.duration;
      const peak = Math.max(0.0001, volume * step.level * 0.28);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(peak, start + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, end);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(end + 0.02);
      const handle = { osc, gain };
      activeNodes.add(handle);
      osc.onended = () => {
        activeNodes.delete(handle);
        try { osc.disconnect(); gain.disconnect(); } catch { /* ignore */ }
      };
    }
    return true;
  } catch {
    return false;
  }
}

export function previewNotificationTone(tone: NotificationTone, volume: number): boolean {
  if (tone === "none") return false;
  const clamped = Math.min(1, Math.max(0, volume));
  if (clamped <= 0) return false;
  const ctx = getAudioContext();
  if (!ctx) return false;
  const steps = TONE_RECIPES[tone];
  if (ctx.state === "running") return playRecipe(ctx, steps, clamped);
  bindAudioUnlock();
  void ctx.resume().then(() => { if (ctx.state === "running") playRecipe(ctx, steps, clamped); }).catch(() => undefined);
  return true;
}

// ── 节流、去重与派发 ──

const DEDUP_WINDOW_MS = 1_500;
const SOUND_EVENT_COOLDOWN_MS = 1_500;
const SOUND_GLOBAL_COOLDOWN_MS = 250;

const lastDesktopByKey = new Map<string, number>();
const lastSoundByKind = new Map<NotificationEventKind, number>();
let lastSoundAt = 0;

export function resetNotificationCooldownsForTest(): void {
  lastDesktopByKey.clear();
  lastSoundByKind.clear();
  lastSoundAt = 0;
  cachedSettings = null;
}

export function canFireDesktopNotification(key: string, now = Date.now()): boolean {
  const prev = lastDesktopByKey.get(key);
  if (prev !== undefined && now - prev < DEDUP_WINDOW_MS) return false;
  lastDesktopByKey.set(key, now);
  if (lastDesktopByKey.size > 256) {
    const oldest = lastDesktopByKey.keys().next().value;
    if (oldest !== undefined) lastDesktopByKey.delete(oldest);
  }
  return true;
}

export function canFireSoundForKind(kind: NotificationEventKind, now = Date.now()): boolean {
  const prev = lastSoundByKind.get(kind);
  if (prev !== undefined && now - prev < SOUND_EVENT_COOLDOWN_MS) return false;
  if (now - lastSoundAt < SOUND_GLOBAL_COOLDOWN_MS) return false;
  lastSoundByKind.set(kind, now);
  lastSoundAt = now;
  return true;
}

export function getWebNotificationPermission(): WebNotificationPermission {
  if (typeof window === "undefined" || typeof window.Notification === "undefined") return "unsupported";
  const perm = window.Notification.permission;
  return perm === "granted" || perm === "denied" || perm === "default" ? perm : "unsupported";
}

export async function requestWebNotificationPermission(): Promise<WebNotificationPermission> {
  if (typeof window === "undefined" || typeof window.Notification === "undefined") return "unsupported";
  try {
    const result = await window.Notification.requestPermission();
    return result === "granted" || result === "denied" ? result : "default";
  } catch {
    return getWebNotificationPermission();
  }
}

export async function sendSystemNotification(
  payload: DesktopNotifyPayload,
  onClickTarget?: (target: DesktopFocusTarget) => void,
): Promise<{ ok: boolean; error?: string }> {
  const bridge = desktopBridge();
  if (bridge?.notify) {
    try {
      const ok = await bridge.notify(payload);
      return ok ? { ok: true } : { ok: false, error: "当前系统不支持桌面通知" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (typeof window === "undefined" || typeof window.Notification === "undefined") {
    return { ok: false, error: "当前浏览器环境不支持桌面通知" };
  }
  if (window.Notification.permission !== "granted") {
    return { ok: false, error: "尚未授予浏览器通知权限" };
  }
  try {
    const notification = new window.Notification(payload.title, { body: payload.body });
    notification.onclick = () => {
      window.focus();
      onClickTarget?.({
        ...(payload.threadId ? { threadId: payload.threadId } : {}),
        ...(payload.runId ? { runId: payload.runId } : {}),
        ...(payload.taskId ? { taskId: payload.taskId } : {}),
      });
      notification.close();
    };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function sendTestNotification(onClickTarget?: (target: DesktopFocusTarget) => void): Promise<{ ok: boolean; error?: string }> {
  return sendSystemNotification({ title: "Tomia", body: "桌面通知已生效。" }, onClickTarget);
}

export function syncDesktopBadge(count: number, settings = loadNotificationSettings()): void {
  const bridge = desktopBridge();
  if (!bridge?.setBadge) return;
  const effective = settings.attention.badgeEnabled ? Math.max(0, Math.trunc(count)) : 0;
  void bridge.setBadge(effective).catch(() => undefined);
}

export function clearDesktopAttention(): void {
  const bridge = desktopBridge();
  if (!bridge?.requestAttention) return;
  void bridge.requestAttention(null).catch(() => undefined);
}

export interface DispatchNotificationResult {
  kind?: NotificationEventKind;
  desktopSent: boolean;
  soundPlayed: boolean;
  attentionRequested: DesktopAttentionLevel;
}

export function dispatchNotificationEvent(
  event: EventRecord,
  context: NotificationEventContext = {},
  options: {
    settings?: NotificationSettings;
    visibility?: WindowVisibilityState;
    now?: number;
    onClickTarget?: (target: DesktopFocusTarget) => void;
    sendDesktop?: (payload: DesktopNotifyPayload) => void;
    playTone?: (tone: NotificationTone, volume: number) => boolean;
    requestAttention?: (level: Exclude<DesktopAttentionLevel, null>) => void;
  } = {},
): DispatchNotificationResult {
  const result: DispatchNotificationResult = { desktopSent: false, soundPlayed: false, attentionRequested: null };
  const classified = classifyNotificationEvent(event, context);
  if (!classified) return result;
  const { kind, payload } = classified;
  result.kind = kind;

  const settings = options.settings ?? loadNotificationSettings();
  const visibility = options.visibility ?? readWindowVisibility();
  const now = options.now ?? Date.now();
  const targetKey = `${kind}:${payload.threadId ?? payload.taskId ?? payload.runId ?? "global"}`;

  if (
    settings.desktop.enabled
    && settings.desktop.events[kind]
    && shouldShowDesktopNotification(settings.desktop.when, visibility)
    && canFireDesktopNotification(targetKey, now)
  ) {
    const finalPayload = applyPrivacyToPayload(kind, payload, settings.desktop.hideBody);
    if (options.sendDesktop) {
      options.sendDesktop(finalPayload);
    } else {
      void sendSystemNotification(finalPayload, options.onClickTarget);
    }
    result.desktopSent = true;
  }

  const tone = settings.sound.tones[kind];
  if (
    settings.sound.enabled
    && tone !== "none"
    && settings.sound.volume > 0
    && shouldPlayNotificationSound(settings.sound.onlyWhenUnfocused, visibility)
    && canFireSoundForKind(kind, now)
  ) {
    const played = options.playTone ? options.playTone(tone, settings.sound.volume) : playToneIfUnlocked(tone, settings.sound.volume);
    result.soundPlayed = played;
  }

  const level = settings.attention.levels[kind];
  if (
    settings.attention.enabled
    && level !== "off"
    && (visibility.hidden || !visibility.focused)
  ) {
    if (options.requestAttention) {
      options.requestAttention(level);
      result.attentionRequested = level;
    } else {
      const bridge = desktopBridge();
      if (bridge?.requestAttention) {
        void bridge.requestAttention(level).catch(() => undefined);
        result.attentionRequested = level;
      }
    }
  }

  return result;
}

function playToneIfUnlocked(tone: Exclude<NotificationTone, "none">, volume: number): boolean {
  const ctx = getAudioContext();
  if (!ctx) return false;
  if (ctx.state !== "running") {
    bindAudioUnlock();
    return false;
  }
  return playRecipe(ctx, TONE_RECIPES[tone], volume);
}

function approvalAction(payload: Record<string, unknown>): string | undefined {
  for (const key of ["command", "tool", "title", "kind"]) {
    const value = textValue(payload[key]);
    if (value) return value;
  }
  const detail = payload.detail;
  if (typeof detail !== "object" || detail === null) return undefined;
  const record = detail as Record<string, unknown>;
  for (const key of ["command", "cmd", "tool", "name", "title"]) {
    const value = textValue(record[key]);
    if (value) return value;
  }
  return undefined;
}

function textValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 160) : undefined;
}
