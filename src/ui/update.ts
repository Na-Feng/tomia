import { useSyncExternalStore } from "react";
import { rpc, UnauthorizedError } from "./api.js";
import { getDesktopBridge, type DesktopUpdateProgress, type DesktopUpdateState } from "./desktop.js";

export interface UpdateCheckInfo {
  current_version: string;
  latest_version?: string;
  update_available: boolean;
  release_url: string;
  release_name?: string;
  release_notes?: string;
  published_at?: string;
  checked_at: string;
  error?: string;
}

export type UpdatePhase = "idle" | "checking" | "available" | "up-to-date" | "downloading" | "downloaded" | "installing" | "error";

export interface UpdateState {
  checking: boolean;
  info: UpdateCheckInfo | null;
  desktop: DesktopUpdateState | null;
  dismissedVersion: string | null;
  modalOpen: boolean;
  installConfirm: boolean;
}

export interface UpdateView {
  phase: UpdatePhase;
  currentVersion: string;
  latestVersion?: string;
  releaseName?: string;
  releaseNotes?: string;
  publishedAt?: string;
  releaseUrl: string;
  checkedAt?: string;
  progress?: DesktopUpdateProgress;
  error?: string;
  errorSource?: "desktop" | "rpc";
  canAutoUpdate: boolean;
  autoDownload: boolean;
  isDesktop: boolean;
  isDesktopDev: boolean;
  dismissed: boolean;
}

export const TOMIA_REPO_URL = "https://github.com/Na-Feng/tomia";
export const TOMIA_RELEASES_URL = `${TOMIA_REPO_URL}/releases`;

const DISMISS_KEY = "tomia.dismissedUpdate";

function readDismissed(): string | null {
  if (typeof localStorage === "undefined") return null;
  try { return localStorage.getItem(DISMISS_KEY); } catch { return null; }
}

let state: UpdateState = {
  checking: false,
  info: null,
  desktop: null,
  dismissedVersion: readDismissed(),
  modalOpen: false,
  installConfirm: false,
};
let autoChecked = false;
let desktopBridgeBound = false;
const listeners = new Set<() => void>();

function setState(patch: Partial<UpdateState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

export function getUpdateState(): UpdateState {
  return state;
}

export function subscribeUpdateState(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useUpdateState(): UpdateState {
  return useSyncExternalStore(subscribeUpdateState, getUpdateState, getUpdateState);
}

export function initDesktopUpdateBridge(): () => void {
  const bridge = getDesktopBridge();
  if (!bridge || desktopBridgeBound) return () => undefined;
  desktopBridgeBound = true;
  const unsubState = bridge.onUpdateState?.((next) => {
    if (isDesktopUpdateState(next)) setState({ desktop: next });
  });
  const unsubOpen = bridge.onOpenUpdateModal?.(() => {
    setState({ modalOpen: true, installConfirm: false });
  });
  void bridge.getUpdateState?.().then((initial) => {
    if (isDesktopUpdateState(initial)) setState({ desktop: initial });
  }).catch(() => undefined);
  return () => {
    desktopBridgeBound = false;
    unsubState?.();
    unsubOpen?.();
  };
}

export function openUpdateModal(triggerCheck = false): void {
  setState({ modalOpen: true, installConfirm: false });
  if (triggerCheck) void checkForUpdates(true);
}

export function closeUpdateModal(): void {
  setState({ modalOpen: false, installConfirm: false });
}

export function beginInstallConfirm(): void {
  setState({ modalOpen: true, installConfirm: true });
}

export function cancelInstallConfirm(): void {
  setState({ installConfirm: false });
}

export function visibleUpdateInfo(current: Pick<UpdateState, "checking" | "info" | "dismissedVersion">): UpdateCheckInfo | null {
  const info = current.info;
  if (!info?.update_available || !info.latest_version) return null;
  if (current.dismissedVersion === info.latest_version) return null;
  return info;
}

export function deriveUpdateView(
  current: Pick<UpdateState, "checking" | "info" | "desktop" | "dismissedVersion">,
  options: { fallbackVersion?: string; hasDesktopBridge?: boolean; isPackaged?: boolean } = {},
): UpdateView {
  const desktop = current.desktop;
  const info = current.info;
  const isDesktop = Boolean(options.hasDesktopBridge) || desktop !== null;
  const canAutoUpdate = desktop ? desktop.isPackaged === true : options.isPackaged === true;
  const isDesktopDev = isDesktop && !canAutoUpdate;
  const currentVersion = desktop?.currentVersion || info?.current_version || options.fallbackVersion || "0.0.3";
  const latestVersion = desktop?.latestVersion || info?.latest_version;
  const releaseName = info?.release_name || desktop?.releaseName;
  const releaseNotes = info?.release_notes || desktop?.releaseNotes;
  const publishedAt = info?.published_at || desktop?.releaseDate;
  const releaseUrl = info?.release_url || desktop?.releasesUrl || TOMIA_RELEASES_URL;
  const checkedAt = desktop?.checkedAt || info?.checked_at;
  const dismissed = Boolean(latestVersion && current.dismissedVersion === latestVersion);

  let phase: UpdatePhase = "idle";
  let error: string | undefined;
  let errorSource: "desktop" | "rpc" | undefined;

  if (desktop?.phase === "installing") {
    phase = "installing";
  } else if (desktop?.phase === "downloaded") {
    phase = "downloaded";
  } else if (desktop?.phase === "downloading") {
    phase = "downloading";
  } else if (current.checking || desktop?.phase === "checking") {
    phase = "checking";
  } else if (desktop?.phase === "error") {
    phase = "error";
    error = desktop.error ?? "应用内更新失败";
    errorSource = "desktop";
  } else if (desktop?.phase === "available" || info?.update_available) {
    phase = "available";
  } else if (info?.error) {
    phase = "error";
    error = info.error;
    errorSource = "rpc";
  } else if (desktop?.phase === "up-to-date" || info !== null) {
    phase = "up-to-date";
  }

  return {
    phase,
    currentVersion,
    ...(latestVersion ? { latestVersion } : {}),
    ...(releaseName ? { releaseName } : {}),
    ...(releaseNotes ? { releaseNotes } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    releaseUrl,
    ...(checkedAt ? { checkedAt } : {}),
    ...(desktop?.progress ? { progress: desktop.progress } : {}),
    ...(error ? { error, errorSource } : {}),
    canAutoUpdate,
    autoDownload: desktop?.autoDownload ?? true,
    isDesktop,
    isDesktopDev,
    dismissed,
  };
}

export function shouldShowUpdateBanner(view: UpdateView): boolean {
  if (view.phase === "installing") return false;
  if (view.phase === "downloaded") return true;
  if (view.phase === "downloading") return view.autoDownload === false;
  if (view.phase === "available") return !view.dismissed;
  if (view.phase === "error" && view.errorSource === "desktop" && Boolean(view.latestVersion)) return !view.dismissed;
  return false;
}

export function dismissUpdateVersion(version: string): void {
  if (typeof localStorage !== "undefined") {
    try { localStorage.setItem(DISMISS_KEY, version); } catch { /* ignore */ }
  }
  setState({ dismissedVersion: version });
}

export async function checkForUpdates(force = false, options: { skipDesktop?: boolean } = {}): Promise<UpdateCheckInfo | null> {
  if (state.checking) return state.info;
  const bridge = getDesktopBridge();
  if (isPackagedDesktop(state) && !options.skipDesktop && bridge?.checkForUpdates) {
    setState({ checking: true });
    try {
      const res = await bridge.checkForUpdates();
      if (isDesktopUpdateState(res)) setState({ desktop: res });
    } catch { /* surfaced via desktop state */ }
    setState({ checking: false });
    return state.info;
  }
  setState({ checking: true });
  const desktopTask = !options.skipDesktop && bridge?.checkForUpdates
    ? bridge.checkForUpdates().then((res) => {
      if (isDesktopUpdateState(res)) setState({ desktop: res });
    }).catch(() => undefined)
    : Promise.resolve();
  try {
    const [info] = await Promise.all([rpc<UpdateCheckInfo>("update.check", { force }), desktopTask]);
    setState({ checking: false, info });
    return info;
  } catch (error) {
    await desktopTask;
    const errorText = error instanceof UnauthorizedError
      ? "工作台会话授权已过期，请刷新页面或重新登录后再检查更新"
      : error instanceof Error ? error.message : String(error);
    const fallback: UpdateCheckInfo = {
      current_version: state.desktop?.currentVersion ?? state.info?.current_version ?? "0.0.3",
      update_available: false,
      release_url: TOMIA_RELEASES_URL,
      checked_at: new Date().toISOString(),
      error: errorText,
    };
    setState({ checking: false, info: fallback });
    return fallback;
  }
}

export async function checkForUpdatesAuto(): Promise<void> {
  if (autoChecked) return;
  autoChecked = true;
  if (isPackagedDesktop(state)) return;
  try {
    const info = await rpc<UpdateCheckInfo>("update.check", { force: false });
    if (!info.error) setState({ info });
  } catch { /* silent background check */ }
}

export async function startDesktopDownload(): Promise<DesktopUpdateState | null> {
  const bridge = getDesktopBridge();
  if (!bridge?.downloadUpdate) return null;
  const res = await bridge.downloadUpdate();
  if (isDesktopUpdateState(res)) {
    setState({ desktop: res });
    return res;
  }
  return null;
}

export async function installDesktopUpdate(): Promise<boolean> {
  const bridge = getDesktopBridge();
  if (!bridge?.installUpdate) return false;
  return Boolean(await bridge.installUpdate());
}

export async function setDesktopAutoDownload(enabled: boolean): Promise<void> {
  const bridge = getDesktopBridge();
  if (!bridge?.setUpdateAutoDownload) return;
  const res = await bridge.setUpdateAutoDownload(enabled);
  if (isDesktopUpdateState(res)) setState({ desktop: res });
}

function isPackagedDesktop(current: Pick<UpdateState, "desktop">): boolean {
  return current.desktop?.isPackaged === true || getDesktopBridge()?.isPackaged === true;
}

export function formatUpdateBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1024) return `${Math.round(safe)} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(safe >= 100 * 1024 ? 0 : 1)} KB`;
  if (safe < 1024 * 1024 * 1024) return `${(safe / (1024 * 1024)).toFixed(1)} MB`;
  return `${(safe / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatUpdateSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "";
  return `${formatUpdateBytes(bytesPerSecond)}/s`;
}

export function formatUpdateDate(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function formatCheckedAgo(iso?: string, now = Date.now()): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  return formatUpdateDate(iso);
}

function isDesktopUpdateState(value: unknown): value is DesktopUpdateState {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return typeof rec.phase === "string" && typeof rec.isPackaged === "boolean" && typeof rec.currentVersion === "string";
}
