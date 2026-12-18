export type EngineName = "claude-code" | "codex" | "antigravity" | "pi" | "acp";

export interface Budget {
  max_usd?: number;
  max_tokens?: number;
  max_turns?: number;
  max_wall_minutes?: number;
}

export interface Spend {
  usd: number;
  input_tokens: number;
  output_tokens: number;
  turns: number;
}

export interface TaskBrief {
  id: string;
  title: string;
  goal: string;
  acceptance: string[];
  scope: { paths: string[]; allow_test_removal?: boolean };
  non_goals: string[];
  depends_on: string[];
  priority?: number;
}

export interface RoleSpec {
  engine: EngineName;
  provider_source?: ProviderSource;
  provider_id?: string;
  magpie_base_url?: string;
  model?: string;
  effort?: string;
  session: "per_task" | "persistent";
  access: "write" | "read_only";
  sandbox: "L0" | "L1" | "L2" | "L3";
  system_prompt?: string;
  command?: string;
  args?: string[];
}

export interface StageSpec {
  id: string;
  type: "agent" | "gate" | "integrate";
  role?: string;
  input?: string[];
  output_schema?: "review_verdict" | "turn_report";
  block_on?: string[];
  snapshot?: "commit";
  checks?: CheckSpec[];
  strategy?: "rebase_then_gate";
  max_bounces: number;
  convergence?: { repeat_finding_limit?: number; non_decreasing_rounds?: number };
  on: Record<string, string>;
}

export interface CheckSpec {
  id: string;
  builtin?: "diff_scope" | "protected_paths" | "test_count_regression";
  run?: string;
  timeout?: string;
  flaky_retries?: number;
}

export interface PipelineSpec {
  version: 1;
  name: string;
  defaults: { budget: Budget; escalate_to: "lead" | "human" | "skip" };
  roles: Record<string, RoleSpec>;
  stages: StageSpec[];
}

export type ApprovalRuleScope = "global" | "project";
export type ApprovalRuleMatchKind = "command_prefix" | "command_glob" | "tool";

export interface ApprovalRule {
  id: string;
  scope: ApprovalRuleScope;
  project_root?: string;
  match_kind: ApprovalRuleMatchKind;
  pattern: string;
  action: "allow" | "deny";
  enabled: boolean;
  created_at: string;
  note?: string;
}

export interface RememberRuleInput {
  scope: ApprovalRuleScope;
  project_root?: string;
  match_kind: ApprovalRuleMatchKind;
  pattern: string;
  note?: string;
}

export interface PolicySpec {
  commands: { allow: string[]; deny: string[] };
  network: { allow_domains: string[] };
  paths: { protected: string[] };
  approval: {
    unknown_command: "allow" | "deny" | "escalate";
    escalate_chain: Array<"lead" | "human">;
    human_timeout: { after: string; then: "allow" | "deny" | "wait" };
    lead_may_approve: string[];
  };
}

export interface EnvironmentSpec {
  leases: Record<string, { type: "port" | "name"; range?: [number, number]; template?: string }>;
  setup: string[];
  teardown: string[];
  passthrough_env: string[];
}

export interface ProjectConfig {
  pipeline: PipelineSpec;
  policy: PolicySpec;
  environment: EnvironmentSpec;
}

export type TaskStatus = "PENDING" | "READY" | "RUNNING" | "DONE" | "BLOCKED" | "CANCELLED" | "ESCALATED";
export type WorkerStatus = "CREATED" | "IDLE" | "RUNNING" | "WAITING_APPROVAL" | "WAITING_INPUT" | "WAITING_QUOTA" | "ERROR" | "ARCHIVED" | "SUSPENDED";

export interface TaskRecord {
  id: string;
  run_id: string;
  brief_id?: string;
  brief: TaskBrief;
  status: TaskStatus;
  stage: string;
  bounces: Record<string, number>;
  attempts: Record<string, number>;
  base_commit: string;
  head_commit: string;
  worktree: string;
  branch: string;
  worker_id?: string;
  spend: Spend;
  started_at?: string;
  finished_at?: string;
  error?: string;
  findings: ReviewFinding[];
  finding_history: ReviewFinding[][];
  unsolved: ReviewFinding[];
  unstable_tests: string[];
  last_diff_uri?: string;
  last_gate_uri?: string;
  last_gate_output?: string;
  last_integration_output?: string;
}

export interface WorkerRecord {
  id: string;
  run_id: string;
  task_id?: string;
  role: string;
  engine: EngineName;
  model?: string;
  status: WorkerStatus;
  worktree: string;
  sandbox: RoleSpec["sandbox"];
  read_only: boolean;
  permission_mode?: ThreadPermissionMode;
  allow_verification_commands?: boolean;
  session_ref?: string;
  compacted_count: number;
  idle_since?: string;
  pgid?: number;
  leases: Record<string, string>;
  current_turn_id?: string;
}

export interface RunRecord {
  id: string;
  project_root: string;
  base_commit?: string;
  status: "RUNNING" | "PAUSED" | "DONE" | "CANCELLED";
  integration_branch: string;
  budget: Budget;
  spend: Spend;
  created_at: string;
  finished_at?: string;
  report_path?: string;
}

export interface SessionRecord {
  id: string;
  worker_id: string;
  engine: EngineName;
  engine_session_ref?: string;
  token_hash: string;
  compacted_count: number;
  tokens_used: number;
}


export interface ArtifactRecord {
  uri: string;
  sha256: string;
  type: string;
  size: number;
  producer: string;
  task_id?: string;
  round?: number;
  commit_sha?: string;
  created_at: string;
}

export interface ApprovalRecord {
  id: string;
  worker_id: string;
  run_id?: string;
  task_id?: string;
  kind: "permission" | "question" | "escalation";
  request: Record<string, unknown>;
  state: "PENDING" | "APPROVED" | "DENIED" | "TIMED_OUT";
  created_at: string;
  decided_at?: string;
  decided_by?: string;
  decision?: unknown;
}

export interface QuestionOption {
  label: string;
  description?: string;
  preview?: string;
}

export interface QuestionField {
  id: string;
  header?: string;
  question: string;
  kind: "choice" | "text" | "boolean" | "number";
  multiSelect?: boolean;
  allowOther?: boolean;
  secret?: boolean;
  required?: boolean;
  defaultValue?: string | boolean | number;
  options?: QuestionOption[];
}

export interface NormalizedQuestionDetail {
  source: "claude_ask" | "claude_dialog" | "codex_input" | "elicitation" | "pi_ask" | "generic";
  title?: string;
  description?: string;
  mode?: "questions" | "form" | "url";
  url?: string;
  questions: QuestionField[];
}

export interface QuestionFieldAnswer {
  selected?: string[];
  otherText?: string;
  text?: string;
  value?: string | number | boolean | string[];
}

export interface NormalizedQuestionAnswer {
  answers: Record<string, QuestionFieldAnswer>;
  status?: "answered" | "skipped";
}

export interface NoteRecord {
  id: string;
  project_root: string;
  source_task: string;
  body: string;
  created_at: string;
}

export interface EventRecord {
  seq: number;
  ts: string;
  type: string;
  run_id?: string;
  task_id?: string;
  worker_id?: string;
  payload: Record<string, unknown>;
}

export interface ReviewFinding {
  id?: string;
  previous_id?: string;
  severity: "blocker" | "major" | "minor" | "nit";
  file: string;
  line: number;
  title: string;
  detail: string;
  suggestion: string;
}

export interface ReviewVerdict {
  verdict: "approve" | "request_changes";
  summary: string;
  findings: ReviewFinding[];
}

export interface TurnReport {
  status: "done" | "blocked" | "needs_input";
  summary: string;
  artifacts?: string[];
  question?: string;
}

export interface AssistantTurnMetrics {
  model?: string;
  duration_ms: number;
  ttft_ms?: number;
  input_tokens?: number;
  output_tokens?: number;
  cached_input_tokens?: number;
  cache_hit_rate?: number;
  tokens_per_sec?: number;
  estimated_rate?: boolean;
  cost_usd?: number;
}

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens?: number;
  cost_usd?: number;
  cache_write_input_tokens?: number;
  context_tokens?: number;
  context_window?: number;
}

export interface ThreadUsage {
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  last_cache_hit_rate?: number;
  low_cache_streak?: number;
  context_tokens?: number;
  context_window?: number;
  updated_at: string;
}

import type { ImageGenerationToolHandlers } from "./image-service.js";
export type { ImageOutputFormat } from "./image-gen.js";
export type {
  ImageGenerateToolInput,
  ImageGenerateToolResult,
  ImageGenerationToolHandlers,
  ImageToolModelInfo,
} from "./image-service.js";

export interface SessionSpec {
  sessionId: string;
  workerId: string;
  role: string;
  cwd: string;
  model?: string;
  effort?: string;
  providerSource?: ProviderSource;
  magpieBaseUrl?: string;
  access: "write" | "read_only";
  sandbox: RoleSpec["sandbox"];
  systemPrompt: string;
  env: Record<string, string>;
  mcpUrl?: string;
  mcpToken?: string;
  mcpToolTimeoutSec?: number;
  skillDirs?: string[];
  externalMcpServers?: ExternalMcpServer[];
  onSidekickRun?: (input: FusionDelegationInput) => Promise<FusionDelegationResult>;
  imageTools?: ImageGenerationToolHandlers;
  engineSessionRef?: string;
  command?: string;
  args?: string[];
  logDir?: string;
  onProcess?: (pid: number) => void;
}

export interface SessionHandle {
  sessionId: string;
  engineSessionRef?: string;
}

export interface TurnInput {
  text: string;
  messageId: string;
  images?: ResolvedImageAttachment[];
  outputSchema?: unknown;
  maxTurns?: number;
  maxBudgetUsd?: number;
}

export type ImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export interface ImageAttachment {
  uri: string;
  sha256: string;
  mime_type: ImageMimeType;
  size: number;
  name?: string;
}

export interface ResolvedImageAttachment extends ImageAttachment {
  local_path: string;
}

export type ThreadStatus = "IDLE" | "RUNNING" | "WAITING_APPROVAL" | "WAITING_INPUT" | "ERROR" | "ARCHIVED";

export type ProviderSource = "native" | "magpie" | "custom";
export type ProviderProtocol = "anthropic-messages" | "openai-responses" | "openai-chat";
export type ThreadInteractionMode = "code" | "plan" | "fusion" | "collab";
export type ThreadPermissionMode = "ask" | "auto";
export type WorkspaceMode = "project" | "worktree" | "none";


export type CollabRoleId = "analyst" | "executor" | "reviewer" | "deliverer";
export type FusionSidekickTier = "standard" | "strong";
export type FusionDelegationMode = "execute" | "explore" | "verify";

export const MAX_COLLAB_ROLE_INSTRUCTIONS = 2000;

export interface CollabRoleProfile {
  engine: EngineName;
  provider_source: ProviderSource;
  provider_id?: string;
  magpie_base_url?: string;
  model?: string;
  effort?: string;
  instructions?: string;
}

export type AssistantTone = "blue" | "green" | "amber" | "rose" | "violet" | "slate";

export type AssistantAvatar =
  | { kind: "preset"; key: string }
  | { kind: "emoji"; value: string; tone: AssistantTone }
  | { kind: "image"; artifact_uri: string };

export interface AssistantRecord {
  id: string;
  name: string;
  avatar: AssistantAvatar;
  description?: string;
  profile: CollabRoleProfile;
  system_prompt: string;
  access: "write" | "read_only";
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export type AssistantRunStatus =
  | "queued" | "starting" | "thinking" | "running_tool" | "generating"
  | "waiting_approval" | "waiting_input" | "done" | "error" | "interrupted" | "skipped";

export interface AssistantRunRecord {
  id: string;
  dispatch_id: string;
  thread_id: string;
  assistant_id: string;
  assistant_name: string;
  avatar: AssistantAvatar;
  order: number;
  status: AssistantRunStatus;
  delegated_by?: "lead";
  task?: string;
  images?: ResolvedImageAttachment[];
  attachments?: ContextAttachment[];
  text: string;
  item_key: string;
  started_at: string;
  ended_at?: string;
  error?: string;
  changed_files?: Array<{ status: string; path: string }>;
  usage?: FusionActorUsage;
}

export interface AssistantSessionRef {
  worker_id: string;
  session_ref?: string;
  signature: string;
  last_seq?: number;
}

export interface FusionConfig {
  lead: CollabRoleProfile;
  sidekick: CollabRoleProfile;
  sidekick_tier: FusionSidekickTier;
  max_delegation_minutes: number;
}

export interface FusionOverrides {
  lead?: Partial<CollabRoleProfile>;
  sidekick?: Partial<CollabRoleProfile>;
  sidekick_tier?: FusionSidekickTier;
  max_delegation_minutes?: number;
}

export interface FusionActorUsage {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  cost_usd: number;
  duration_ms: number;
  turns: number;
}

export interface FusionUsage {
  lead: FusionActorUsage;
  sidekick: FusionActorUsage;
}

export interface FusionDelegationInput {
  brief: string;
  mode?: FusionDelegationMode;
  constraints?: string[];
  acceptance?: string[];
  target_files?: string[];
  reset_context?: boolean;
  assistant_id?: string;
}

export interface FusionDelegationStep {
  key: string;
  name: string;
  summary: string;
  status: "running" | "done" | "interrupted";
  category?: string;
  duration_ms?: number;
}

export interface FusionDelegationResult {
  delegation_id: string;
  status: "done" | "blocked" | "interrupted" | "error";
  mode: FusionDelegationMode;
  summary: string;
  summary_artifact_uri?: string;
  diff_summary: string;
  changed_files: Array<{ status: string; path: string }>;
  changed_files_total?: number;
  changed_files_truncated?: boolean;
  context_pressure?: "high";
  inline_diff?: string;
  diff_artifact_uri?: string;
  error?: string;
  usage: { input_tokens: number; output_tokens: number; cached_input_tokens?: number; cache_write_input_tokens?: number; cost_usd: number; duration_ms: number };
  sidekick_engine: EngineName;
  sidekick_model?: string;
  reused_session: boolean;
  assistant_id?: string;
  assistant_name?: string;
}

export interface CollabConfig {
  roles: Record<CollabRoleId, CollabRoleProfile>;
  max_delivery_rounds: number;
  max_task_review_rounds: number;
  confirm_plan?: boolean;
}

export interface CollabOverrides {
  roles?: Partial<Record<CollabRoleId, CollabRoleProfile>>;
  max_delivery_rounds?: number;
  max_task_review_rounds?: number;
  confirm_plan?: boolean;
}

export interface AcceptanceItem {
  id: string;
  title: string;
  verification: string;
}

export interface CollabTaskSpec {
  id: string;
  title: string;
  goal: string;
  acceptance: string[];
  target_files: string[];
}

export interface PlanBundle {
  spec_markdown: string;
  assumptions: string[];
  acceptance_criteria: AcceptanceItem[];
  tasks: CollabTaskSpec[];
}

export interface DeliveryCheckResult {
  id: string;
  title: string;
  status: "PASS" | "FAIL";
  evidence: string;
}

export interface DeliveryVerdict {
  verdict: "PASS" | "FAIL";
  checklist: DeliveryCheckResult[];
  rework_tasks?: CollabTaskSpec[];
  conclusion_markdown: string;
}

export type CollabPhase =
  | "ANALYZING"
  | "EXECUTING"
  | "REVIEWING"
  | "DELIVERING"
  | "COMPLETED"
  | "FAILED_DELIVERY"
  | "ERROR"
  | "CANCELLED";

export interface CollabTaskState {
  spec: CollabTaskSpec;
  round: number;
  status: "PENDING" | "EXECUTING" | "REVIEWING" | "DONE" | "FAILED";
  review_rounds: number;
  summary?: string;
  unsolved_findings?: ReviewFinding[];
  last_diff_summary?: string;
  executor_session_ref?: string;
  reviewer_session_ref?: string;
}

export interface CollabRoleUsage {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  context_tokens?: number;
  context_window?: number;
  cost_usd: number;
  duration_ms: number;
  turns: number;
}

export interface CollabDeliveryRoundRecord {
  round: number;
  verdict: DeliveryVerdict;
  artifact_uri?: string;
  created_at: string;
}

export interface CollabSummary {
  run_id: string;
  phase: CollabPhase;
  task_index: number;
  task_total: number;
  delivery_round: number;
  max_delivery_rounds: number;
  active_role?: CollabRoleId;
  recoverable?: boolean;
}

export interface CollabRunRecord {
  id: string;
  thread_id: string;
  cwd: string;
  is_git: boolean;
  requirement: string;
  images?: ImageAttachment[];
  phase: CollabPhase;
  config_snapshot: CollabConfig;
  base_snapshot: string;
  plan?: PlanBundle;
  plan_artifact_uri?: string;
  tasks: CollabTaskState[];
  current_task_index: number;
  delivery_round: number;
  rework_round: number;
  delivery_history: CollabDeliveryRoundRecord[];
  role_usage: Record<CollabRoleId, CollabRoleUsage>;
  role_session_refs?: Partial<Record<CollabRoleId, string>>;
  active_role?: CollabRoleId;
  active_worker_id?: string;
  error?: string;
  recoverable?: boolean;
  interrupted_reason?: string;
  report_artifact_uri?: string;
  created_at: string;
  updated_at: string;
  finished_at?: string;
}

export interface ThreadRecord {
  id: string;
  title: string;
  engine: EngineName;
  provider_source?: ProviderSource;
  provider_id?: string;
  magpie_base_url?: string;
  model?: string;
  effort?: string;
  project_root?: string;
  is_git?: boolean;
  workspace_mode: WorkspaceMode;
  cwd: string;
  branch?: string;
  base_commit: string;
  worker_id: string;
  interaction_mode?: ThreadInteractionMode;
  permission_mode?: ThreadPermissionMode;
  engine_session_ref?: string;
  needs_context_handoff?: boolean;
  handoff_artifact_uri?: string;
  forked_from_thread_id?: string;
  forked_at_seq?: number;
  status: ThreadStatus;
  error?: string;
  usage?: ThreadUsage;
  collab_run_id?: string;
  pipeline_run_id?: string;
  pipeline_task_id?: string;
  collab_overrides?: CollabOverrides;
  collab_summary?: CollabSummary;
  fusion_overrides?: FusionOverrides;
  assistant_usage?: Record<string, FusionActorUsage>;
  assistant_relay_seq?: number;
  assistant_sessions?: Record<string, AssistantSessionRef>;
  fusion_sidekick_worker_id?: string;
  fusion_sidekick_session_ref?: string;
  fusion_usage?: FusionUsage;
  created_at: string;
  updated_at: string;
}

export interface BoundWorkspace {
  path: string;
  name: string;
  is_git: boolean;
  last_used_at: string;
}

export interface CustomModelConfig {
  id: string;
  label?: string;
  enabled: boolean;
  reasoning?: boolean;
  reasoning_levels?: string[];
  supports_image?: boolean;
  outputs_image?: boolean;
  context_window?: number;
}

export interface CustomProviderRecord {
  id: string;
  name: string;
  preset?: string;
  enabled: boolean;
  protocol: ProviderProtocol;
  base_url: string;
  anthropic_base_url?: string;
  headers?: Record<string, string>;
  models: CustomModelConfig[];
  created_at: string;
  updated_at: string;
}

export interface SafeCustomProvider extends CustomProviderRecord {
  has_key: boolean;
  key_mask?: string;
  compatible_engines: EngineName[];
}

export interface ProviderPreset {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  base_url: string;
  anthropic_base_url?: string;
  brand?: string;
  models: CustomModelConfig[];
}

export interface DefaultImageModelConfig {
  source: "magpie" | "custom";
  provider_id?: string;
  model: string;
}

export interface EngineSettingsRecord {
  claude_binary?: string;
  codex_binary?: string;
  agy_binary?: string;
  agy_args?: string[];
  acp_command?: string;
  acp_args?: string[];
  acp_env?: Record<string, string>;
  magpie_url_override?: string;
  default_image_model?: DefaultImageModelConfig;
}

export interface DiscoveredModel {
  id: string;
  label: string;
  provider_id: string;
  provider_label?: string;
  is_routing_group?: boolean;
  source: ProviderSource;
  reasoning: boolean;
  reasoning_levels: string[];
  supports_image: boolean;
  outputs_image?: boolean;
  native_endpoints?: string[];
  context_window?: number;
  protocol?: ProviderProtocol;
  compatible_engines?: EngineName[];
}

export interface EngineInstallHint {
  command: string;
  upgrade_command?: string;
  docs_url: string;
}

export interface DiscoveredEngine {
  engine: EngineName;
  installed: boolean;
  version?: string;
  resolved_path?: string;
  min_version?: string;
  version_compatible?: boolean;
  install_hint?: EngineInstallHint;
  native_authenticated: boolean;
  native_default_model?: string;
  native_models?: DiscoveredModel[];
  subscription_tier?: string;
  auth_hint?: string;
  capabilities: Record<string, unknown>;
}

export interface DiscoverySnapshot {
  magpie: {
    status: "online" | "offline_configured" | "not_found";
    base_url: string;
    version?: string;
    configured_providers: Array<{ id: string; name: string; preset?: string }>;
    models: DiscoveredModel[];
  };
  engines: DiscoveredEngine[];
  detected_at: string;
  partial?: boolean;
  custom_providers?: SafeCustomProvider[];
  engine_settings?: EngineSettingsRecord;
}

export interface QueuedMessageSummary {
  id: string;
  text: string;
  image_count: number;
  created_at: string;
}

export type ContextAttachmentKind = "file" | "pdf" | "git" | "url";

export interface ContextAttachment {
  uri: string;
  name: string;
  kind: ContextAttachmentKind;
  mime_type: string;
  size: number;
  line_count: number;
  preview: string;
  truncated: boolean;
  note?: string;
}

export interface GitContextSource {
  id: string;
  kind: "unstaged" | "staged" | "commit";
  label: string;
  detail: string;
  ref?: string;
}

export interface PersistedQueueItem {
  id: string;
  thread_id: string;
  position: number;
  text: string;
  images?: ImageAttachment[];
  attachments?: ContextAttachment[];
  assistants?: string[];
  created_at: string;
}

export type ThreadItemKind = "user" | "assistant" | "tool" | "thinking" | "approval" | "notice";

export interface ThreadItemRecord {
  seq: number;
  thread_id: string;
  kind: ThreadItemKind;
  item_key?: string;
  data: Record<string, unknown>;
  created_at: string;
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

export interface TurnReceipt {
  accepted: boolean;
  turnId?: string;
  delivery?: "native" | "queued";
  reason?: string;
}

export type EngineEvent =
  | { type: "session.opened"; ref: string }
  | { type: "turn.started"; turnId?: string }
  | { type: "message.delta"; text: string }
  | { type: "message.image"; mimeType: string; data: string; alt?: string }
  | { type: "message.completed"; text: string; structured?: unknown }
  | { type: "reasoning.delta"; text: string }
  | { type: "reasoning.completed"; text?: string; durationMs?: number }
  | { type: "tool.output"; name?: string; toolCallId?: string; delta: string; stream?: "stdout" | "stderr" }
  | { type: "turn.status"; phase: "starting" | "thinking" | "compacting" | "generating_image" }
  | { type: "tool.started"; name: string; input: unknown; toolCallId?: string }
  | { type: "tool.completed"; name: string; output: unknown; toolCallId?: string }
  | { type: "usage.reported"; usage: Usage }
  | { type: "context.compacted"; summary?: string }
  | { type: "approval.requested"; requestId: string; kind: string; detail: unknown }
  | { type: "question.asked"; requestId: string; detail: unknown }
  | { type: "rate_limited"; resetAt?: string; message?: string }
  | { type: "turn.retrying"; attempt?: number; maxAttempts?: number; retryDelayMs?: number; errorStatus?: number; message?: string }
  | { type: "prompt.suggestion"; suggestion: string }
  | { type: "turn.completed"; outcome: "done" | "blocked" | "needs_input" | "interrupted" }
  | { type: "diagnostic"; level: "info" | "warn" | "error"; message: string }
  | { type: "turn.failed"; kind: string; message: string };

export interface EngineAdapter {
  engine: EngineName;
  capabilities(): Promise<Record<string, unknown>>;
  open(spec: SessionSpec): Promise<SessionHandle>;
  sendTurn(handle: SessionHandle, input: TurnInput): Promise<TurnReceipt>;
  steer(handle: SessionHandle, text: string): Promise<TurnReceipt>;
  interrupt(handle: SessionHandle): Promise<void>;
  respond(handle: SessionHandle, requestId: string, decision: unknown): Promise<void>;
  suspend(handle: SessionHandle): Promise<void>;
  compact?(handle: SessionHandle, options?: { focus?: string }): Promise<{ summary?: string; native: true }>;
  updateConfig?(handle: SessionHandle, patch: { model?: string; effort?: string; access?: "write" | "read_only" }): Promise<boolean>;
  resume(ref: string, spec: SessionSpec): Promise<SessionHandle>;
  close(handle: SessionHandle): Promise<void>;
  events(handle: SessionHandle): AsyncIterable<EngineEvent>;
}

export interface CheckResult {
  id: string;
  passed: boolean;
  truncated?: boolean;
  output: string;
  duration_ms: number;
}

export interface GateReport {
  passed: boolean;
  checks: CheckResult[];
  commit_sha: string;
  test_count: number;
}

export interface LeaseRecord {
  id: string;
  worker_id: string;
  kind: string;
  value: string;
  heartbeat_at: string;
}

export interface ThreadSearchHit {
  thread_id: string;
  title: string;
  status: ThreadStatus;
  project_root?: string;
  engine: EngineName;
  model?: string;
  updated_at: string;
  match_source: "title" | "message";
  item_seq?: number;
  snippet?: string;
}

export interface ThreadExportResult {
  filename: string;
  mime_type: string;
  content: string;
}

export interface ExternalMcpServer {
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  bearer_token_env_var?: string;
  timeout_sec?: number;
  source: string;
}

export interface DiscoveredSkill {
  name: string;
  description: string;
  path: string;
  source: ".tomia" | ".agents" | ".claude" | ".codex" | ".pi" | "global";
  body: string;
}


