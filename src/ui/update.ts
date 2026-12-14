import { useSyncExternalStore } from "react";
import { rpc } from "./api.js";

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

export interface UpdateState {
  checking: boolean;
  info: UpdateCheckInfo | null;
  dismissedVersion: string | null;
}

export const TOMIA_REPO_URL = "https://github.com/Na-Feng/tomia";
export const TOMIA_RELEASES_URL = `${TOMIA_REPO_URL}/releases`;

const DISMISS_KEY = "tomia.dismissedUpdate";

function readDismissed(): string | null {
  if (typeof localStorage === "undefined") return null;
  try { return localStorage.getItem(DISMISS_KEY); } catch { return null; }
}

let state: UpdateState = { checking: false, info: null, dismissedVersion: readDismissed() };
let autoChecked = false;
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

export function visibleUpdateInfo(current: UpdateState): UpdateCheckInfo | null {
  const info = current.info;
  if (!info?.update_available || !info.latest_version) return null;
  if (current.dismissedVersion === info.latest_version) return null;
  return info;
}

export function dismissUpdateVersion(version: string): void {
  if (typeof localStorage !== "undefined") {
    try { localStorage.setItem(DISMISS_KEY, version); } catch { /* ignore */ }
  }
  setState({ dismissedVersion: version });
}

export async function checkForUpdates(force = false): Promise<UpdateCheckInfo | null> {
  if (state.checking) return state.info;
  setState({ checking: true });
  try {
    const info = await rpc<UpdateCheckInfo>("update.check", { force });
    setState({ checking: false, info });
    return info;
  } catch (error) {
    const fallback: UpdateCheckInfo = {
      current_version: state.info?.current_version ?? "0.1.0",
      update_available: false,
      release_url: TOMIA_RELEASES_URL,
      checked_at: new Date().toISOString(),
      error: error instanceof Error ? error.message : String(error),
    };
    setState({ checking: false, info: fallback });
    return fallback;
  }
}

export async function checkForUpdatesAuto(): Promise<void> {
  if (autoChecked) return;
  autoChecked = true;
  try {
    const info = await rpc<UpdateCheckInfo>("update.check", { force: false });
    if (!info.error) setState({ info });
  } catch { /* silent background check */ }
}
