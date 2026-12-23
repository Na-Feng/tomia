export interface BoundWorkspace {
  path: string;
  name: string;
  is_git: boolean;
  last_used_at: string;
}

export type WorkspaceChangeSource = "staged" | "unstaged" | "untracked" | "conflicted" | "branch" | "commit";

export interface WorkspaceFileChange {
  path: string;
  old_path?: string;
  status: "M" | "A" | "D" | "U" | "R" | "C" | "T" | "!";
  source?: WorkspaceChangeSource;
  additions: number;
  deletions: number;
  binary?: boolean;
  too_large?: boolean;
  size?: number;
}

export interface WorkspaceGitStatus {
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  detached: boolean;
  unborn: boolean;
  in_progress: string[];
  staged: WorkspaceFileChange[];
  unstaged: WorkspaceFileChange[];
  untracked: WorkspaceFileChange[];
  conflicted: WorkspaceFileChange[];
  files: WorkspaceFileChange[];
}

export interface WorkspaceDiffResult {
  diff: string;
  diff_hash: string;
  binary?: boolean;
  too_large?: boolean;
  truncated?: boolean;
  size?: number;
}

export interface WorkspaceBranchCandidate {
  ref: string;
  kind: "remote-default" | "upstream" | "local" | "remote";
  oid: string;
  is_default?: boolean;
}

export interface WorkspaceBranchEntry {
  name: string;
  kind: "local" | "remote";
  current: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  oid: string;
  worktree_path?: string;
}

export interface WorkspaceBranchDiffResult {
  base_ref: string | null;
  merge_base: string | null;
  head: string | null;
  candidates: WorkspaceBranchCandidate[];
  files: WorkspaceFileChange[];
  diff: string;
  diff_hash: string;
  truncated?: boolean;
  warning?: string;
}

export interface WorkspaceImageDiffSide {
  data_url: string;
  mime: string;
  size: number;
}

export interface WorkspaceImageDiffResult {
  path: string;
  old?: WorkspaceImageDiffSide;
  new?: WorkspaceImageDiffSide;
}

export interface WorkspaceStashEntry {
  ref: string;
  index: number;
  branch: string;
  message: string;
  date: string;
}

export interface WorkspaceWorktreeEntry {
  path: string;
  branch?: string;
  head?: string;
  is_main: boolean;
  bare?: boolean;
  detached?: boolean;
  prunable?: boolean;
  thread_id?: string;
  thread_title?: string;
  thread_status?: string;
  size_bytes?: number;
}

export interface TurnSnapshotFile {
  path: string;
  status: "M" | "A" | "D" | "R";
  additions: number;
  deletions: number;
}

export interface TurnSnapshotRecord {
  id: string;
  thread_id: string;
  turn_key: string;
  cwd: string;
  before_tree: string;
  after_tree: string;
  diff_uri?: string;
  files: TurnSnapshotFile[];
  reversible: boolean;
  status: "applied" | "undone";
  created_at: string;
  updated_at: string;
}

export interface WorkspaceTreeEntry {
  name: string;
  path: string;
  kind: "dir" | "file";
  size?: number;
}

export interface WorkspaceCommitEntry {
  hash: string;
  short_hash: string;
  author: string;
  date: string;
  subject: string;
}

export interface WorkspaceCommitDetail extends WorkspaceCommitEntry {
  files: WorkspaceFileChange[];
  diff: string;
}
