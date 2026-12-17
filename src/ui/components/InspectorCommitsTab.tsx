import { useCallback, useEffect, useState } from "react";
import type { WorkspaceCommitDetail, WorkspaceCommitEntry } from "../../types";
import { rpc } from "../api";
import { dispatchComposerCommand } from "../composerBridge";
import { IconArrowLeft, IconBranch, IconCopy, IconHistory, IconMention, IconRefresh } from "../icons";
import { useWorkbench } from "../store";
import { pushToast } from "../toast";
import { Tooltip } from "./Overlay";
import { MascotEmpty } from "./TomiaMascot";
import { GutterDiffView } from "./WorkspaceDiffPane";

function formatCommitDate(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 30) return `${Math.floor(diffSec / 86400)} 天前`;
  return iso.slice(0, 10);
}

interface CommitsResponse {
  branch: string;
  commits: WorkspaceCommitEntry[];
  has_more: boolean;
}

export function InspectorCommitsTab() {
  const state = useWorkbench();
  const thread = state.activeThreadId ? state.threads.find((t) => t.id === state.activeThreadId) : undefined;
  const threadId = thread?.id ?? undefined;
  const noGit = thread ? thread.workspace_mode === "none" || thread.is_git === false : !state.project;

  const [branch, setBranch] = useState("");
  const [commits, setCommits] = useState<WorkspaceCommitEntry[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [detail, setDetail] = useState<WorkspaceCommitDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const loadCommits = useCallback(async (skip = 0, append = false) => {
    if (noGit) {
      setCommits([]);
      setHasMore(false);
      return;
    }
    if (append) setLoadingMore(true);
    else setLoading(true);
    setError(null);
    try {
      const res = await rpc<CommitsResponse>("workspace.commits", {
        ...(threadId ? { thread_id: threadId } : {}),
        limit: 30,
        skip,
      });
      setBranch(res.branch);
      setHasMore(res.has_more);
      setCommits((prev) => (append ? [...prev, ...res.commits] : res.commits));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (append) setLoadingMore(false);
      else setLoading(false);
    }
  }, [noGit, threadId]);

  useEffect(() => {
    setSelectedHash(null);
    setSelectedFile(null);
    setDetail(null);
    void loadCommits(0, false);
  }, [loadCommits]);

  const loadDetail = useCallback(async (hash: string, file?: string) => {
    setLoadingDetail(true);
    setError(null);
    try {
      const res = await rpc<WorkspaceCommitDetail>("workspace.commit_diff", {
        ...(threadId ? { thread_id: threadId } : {}),
        hash,
        ...(file ? { file } : {}),
      });
      setDetail(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDetail(false);
    }
  }, [threadId]);

  function openCommit(hash: string) {
    setSelectedHash(hash);
    setSelectedFile(null);
    void loadDetail(hash);
  }

  function selectCommitFile(file: string) {
    if (!selectedHash) return;
    const nextFile = selectedFile === file ? null : file;
    setSelectedFile(nextFile);
    void loadDetail(selectedHash, nextFile ?? undefined);
  }

  function mentionCommit(entry: WorkspaceCommitEntry) {
    dispatchComposerCommand({
      type: "insert",
      text: `请结合提交 \`${entry.short_hash}\`（${entry.subject}）分析：`,
    });
    pushToast(`已带入提交 ${entry.short_hash}`, "info");
  }

  if (noGit) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-[var(--muted)]">
        {thread?.workspace_mode === "none" ? "当前为自由对话模式，未绑定工作目录。" : "当前目录未初始化 Git，暂无提交历史。"}
      </div>
    );
  }

  if (selectedHash) {
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
        <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--sidebar)] px-2">
          <button
            type="button"
            onClick={() => { setSelectedHash(null); setSelectedFile(null); setDetail(null); }}
            className="flex h-6 items-center gap-1 rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconArrowLeft size={12} />
            <span>提交列表</span>
          </button>
          <span className="font-mono text-2xs text-[var(--text-secondary)]">{detail?.short_hash ?? selectedHash.slice(0, 7)}</span>
          {detail && (
            <div className="flex items-center gap-1">
              <Tooltip content="引用该提交提问">
                <button
                  type="button"
                  aria-label="引用该提交提问"
                  onClick={() => mentionCommit(detail)}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  <IconMention size={12} />
                </button>
              </Tooltip>
              <Tooltip content="复制完整哈希">
                <button
                  type="button"
                  aria-label="复制完整哈希"
                  onClick={() => { void navigator.clipboard.writeText(detail.hash); pushToast("已复制提交哈希", "info"); }}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  <IconCopy size={12} />
                </button>
              </Tooltip>
            </div>
          )}
        </div>

        {loadingDetail && !detail ? (
          <div className="flex flex-1 items-center justify-center text-xs text-[var(--muted)]">正在加载提交详情...</div>
        ) : error ? (
          <div className="p-4 text-center text-xs text-[var(--err)]">{error}</div>
        ) : detail ? (
          <>
            <div className="shrink-0 border-b border-[var(--border)] bg-[var(--panel)]/50 px-3 py-2.5 space-y-1">
              <div className="text-xs font-medium text-[var(--text)]">{detail.subject}</div>
              <div className="flex items-center gap-2 text-2xs text-[var(--muted)]">
                <span>{detail.author}</span>
                <span>·</span>
                <span>{formatCommitDate(detail.date)}</span>
                <span>·</span>
                <span className="font-mono">{detail.files.length} 文件</span>
              </div>
            </div>

            {detail.files.length > 0 && (
              <div className="max-h-40 shrink-0 overflow-y-auto border-b border-[var(--border)] p-1.5 space-y-0.5">
                {detail.files.map((file) => {
                  const active = selectedFile === file.path;
                  const badgeColor = file.status === "A" ? "text-[var(--ok)]" : file.status === "D" ? "text-[var(--err)]" : "text-[var(--muted)]";
                  return (
                    <button
                      key={file.path}
                      type="button"
                      onClick={() => selectCommitFile(file.path)}
                      className={`flex h-7 w-full items-center justify-between gap-2 rounded-md px-2 text-left font-mono text-2xs transition-colors cursor-pointer ${active ? "surface-selected font-medium" : "text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className={`w-3 shrink-0 font-semibold ${badgeColor}`}>{file.status}</span>
                        <span className="truncate">{file.path}</span>
                      </span>
                      <span className="shrink-0 tabular-nums">
                        {file.additions > 0 && <span className="mr-1 text-[var(--ok)]">+{file.additions}</span>}
                        {file.deletions > 0 && <span className="text-[var(--err)]">-{file.deletions}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-auto">
              {detail.diff ? (
                <GutterDiffView
                  text={detail.diff}
                  onQuoteLine={(file, line, code) => {
                    dispatchComposerCommand({ type: "quote", quote: code, file, line });
                    pushToast(`已引用 ${file}:${line}`, "info");
                  }}
                />
              ) : (
                <div className="p-6 text-center text-xs text-[var(--muted)]">该提交暂无文本 Diff</div>
              )}
            </div>
          </>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--sidebar)] px-3">
        <span className="flex min-w-0 items-center gap-1.5 font-mono text-xs text-[var(--text-secondary)]">
          <IconBranch size={12} className="shrink-0 text-[var(--muted)]" />
          <span className="truncate">{branch || state.branch || "HEAD"}</span>
        </span>
        <Tooltip content="刷新提交历史">
          <button
            type="button"
            aria-label="刷新提交历史"
            onClick={() => void loadCommits(0, false)}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconRefresh size={14} />
          </button>
        </Tooltip>
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-1">
        {error ? (
          <div className="p-4 text-center text-xs text-[var(--err)]">{error}</div>
        ) : loading ? (
          <div className="p-4 text-center text-xs text-[var(--muted)]">正在读取提交记录...</div>
        ) : commits.length === 0 ? (
          <MascotEmpty name="scene-coffee" size={56} title="暂无提交记录" className="p-4 text-xs text-[var(--muted)]" />
        ) : (
          <>
            {commits.map((entry) => (
              <button
                key={entry.hash}
                type="button"
                onClick={() => openCommit(entry.hash)}
                className="flex w-full flex-col gap-1 rounded-lg border border-transparent px-2.5 py-2 text-left transition-colors hover:border-[var(--border)] hover:bg-[var(--hover)] cursor-pointer"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-[var(--text)]">{entry.subject}</span>
                  <span className="shrink-0 rounded bg-[var(--panel-alt)] px-1.5 py-0.5 font-mono text-2xs text-[var(--muted)]">{entry.short_hash}</span>
                </div>
                <div className="flex items-center gap-1.5 text-2xs text-[var(--muted)]">
                  <IconHistory size={12} className="shrink-0" />
                  <span className="truncate">{entry.author}</span>
                  <span>·</span>
                  <span className="shrink-0">{formatCommitDate(entry.date)}</span>
                </div>
              </button>
            ))}
            {hasMore && (
              <div className="pt-2 text-center">
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => void loadCommits(commits.length, true)}
                  className="h-7 rounded-lg border border-[var(--border)] px-3 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] disabled:opacity-50 cursor-pointer"
                >
                  {loadingMore ? "加载中..." : "加载更多"}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
