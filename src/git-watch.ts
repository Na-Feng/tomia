import { existsSync, realpathSync, watch, type FSWatcher } from "node:fs";
import { resolve } from "node:path";
import { isGitRepository, resolveGitDir } from "./git.js";
import type { Logger } from "./log.js";

const DEBOUNCE_MS = 300;
const GRACE_CLOSE_MS = 5_000;
const IGNORED_SEGMENTS = new Set([".git", "node_modules", ".tomia", "dist", ".next", ".turbo", "__pycache__"]);

interface WatchedRepo {
  root: string;
  threads: Set<string>;
  watchers: FSWatcher[];
  debounceTimer?: NodeJS.Timeout;
  graceTimer?: NodeJS.Timeout;
}

export class GitWorkspaceWatcher {
  private readonly repos = new Map<string, WatchedRepo>();
  private readonly threadToRepo = new Map<string, string>();
  private closed = false;

  constructor(
    private readonly onChanged: (threadId: string) => void,
    private readonly log?: Logger,
  ) {}

  async watchThread(threadId: string, cwd: string): Promise<void> {
    if (this.closed || !threadId || !cwd || !existsSync(cwd)) return;
    if (!await isGitRepository(cwd)) return;
    const root = realpathSync(cwd);
    const prevRoot = this.threadToRepo.get(threadId);
    if (prevRoot === root) {
      const existing = this.repos.get(root);
      if (existing?.graceTimer) { clearTimeout(existing.graceTimer); existing.graceTimer = undefined; }
      return;
    }
    if (prevRoot) this.unwatchThread(threadId);
    this.threadToRepo.set(threadId, root);

    let entry = this.repos.get(root);
    if (entry) {
      if (entry.graceTimer) { clearTimeout(entry.graceTimer); entry.graceTimer = undefined; }
      entry.threads.add(threadId);
      return;
    }

    entry = { root, threads: new Set([threadId]), watchers: [] };
    this.repos.set(root, entry);
    await this.attachWatchers(entry);
  }

  unwatchThread(threadId: string): void {
    const root = this.threadToRepo.get(threadId);
    if (!root) return;
    this.threadToRepo.delete(threadId);
    const entry = this.repos.get(root);
    if (!entry) return;
    entry.threads.delete(threadId);
    if (entry.threads.size === 0 && !entry.graceTimer) {
      entry.graceTimer = setTimeout(() => {
        if (entry.threads.size === 0) this.disposeRepo(root);
      }, GRACE_CLOSE_MS);
      entry.graceTimer.unref();
    }
  }

  close(): void {
    this.closed = true;
    for (const root of [...this.repos.keys()]) this.disposeRepo(root);
    this.threadToRepo.clear();
  }

  private scheduleNotify(entry: WatchedRepo): void {
    if (this.closed || entry.debounceTimer) return;
    entry.debounceTimer = setTimeout(() => {
      entry.debounceTimer = undefined;
      for (const threadId of entry.threads) this.onChanged(threadId);
    }, DEBOUNCE_MS);
    entry.debounceTimer.unref();
  }

  private async attachWatchers(entry: WatchedRepo): Promise<void> {
    const gitDir = await resolveGitDir(entry.root);
    const addWatcher = (target: string, recursive: boolean, filter: (name: string) => boolean) => {
      if (!existsSync(target)) return;
      try {
        const w = watch(target, { recursive }, (_event, filename) => {
          const name = typeof filename === "string" ? filename.replace(/\\/g, "/") : "";
          if (name && !filter(name)) return;
          this.scheduleNotify(entry);
        });
        w.on("error", () => undefined);
        entry.watchers.push(w);
      } catch (error) {
        this.log?.warn("git_watch.attach_failed", { target, error: error instanceof Error ? error.message : String(error) });
      }
    };

    if (gitDir) {
      addWatcher(gitDir, false, (name) => name === "HEAD" || name === "index" || name === "MERGE_HEAD" || name === "FETCH_HEAD" || name === "ORIG_HEAD" || name.startsWith("rebase-"));
      addWatcher(resolve(gitDir, "refs/heads"), process.platform === "darwin" || process.platform === "win32", () => true);
    }
    const supportsRecursive = process.platform === "darwin" || process.platform === "win32";
    addWatcher(entry.root, supportsRecursive, (name) => {
      const first = name.split("/")[0] ?? "";
      return !IGNORED_SEGMENTS.has(first);
    });
  }

  private disposeRepo(root: string): void {
    const entry = this.repos.get(root);
    if (!entry) return;
    this.repos.delete(root);
    if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    for (const w of entry.watchers) {
      try { w.close(); } catch { /* ignore */ }
    }
  }
}
