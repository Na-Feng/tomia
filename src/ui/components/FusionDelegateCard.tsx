import { useState } from "react";
import type { FusionDelegationStep, ThreadItemRecord } from "../../types";
import { IconDone, IconFailed, IconFile, IconFusion, IconSpinner, IconWarning } from "../icons";
import { openArtifactInInspector } from "../threadActions";
import { Collapse, CollapseCaret } from "./Overlay";
import { formatSmartDuration, formatTokenCount } from "../formatUtils";

const MODE_LABELS: Record<string, string> = {
  execute: "执行",
  explore: "只读探索",
  verify: "验证",
};

export function FusionDelegateCard({ item }: { item: ThreadItemRecord }) {
  const status = String(item.data.status ?? "running");
  const running = status === "running";
  const [open, setOpen] = useState(running);
  const mode = String(item.data.mode ?? "execute");
  const brief = String(item.data.brief ?? item.data.message ?? "");
  const model = typeof item.data.sidekick_model === "string" && item.data.sidekick_model ? item.data.sidekick_model : String(item.data.sidekick_engine ?? "sidekick");
  const reused = item.data.reused_session === true;
  const steps = (Array.isArray(item.data.steps) ? item.data.steps : []) as FusionDelegationStep[];
  const changedFiles = (Array.isArray(item.data.changed_files) ? item.data.changed_files : []) as Array<{ status: string; path: string }>;
  const diffSummary = typeof item.data.diff_summary === "string" ? item.data.diff_summary : "";
  const summary = typeof item.data.summary === "string" ? item.data.summary : "";
  const errorText = typeof item.data.error === "string" ? item.data.error : "";
  const diffArtifactUri = typeof item.data.diff_artifact_uri === "string" ? item.data.diff_artifact_uri : undefined;
  const durationMs = typeof item.data.duration_ms === "number" ? item.data.duration_ms : undefined;
  const usage = item.data.usage as { input_tokens?: number; output_tokens?: number; cost_usd?: number } | undefined;
  const runningStep = [...steps].reverse().find((s) => s.status === "running");

  const statusIcon = running
    ? <IconSpinner size={14} className="shrink-0 animate-spin text-[var(--accent)]" />
    : status === "done"
      ? <IconDone size={14} className="shrink-0 text-[var(--ok)]" />
      : status === "blocked"
        ? <IconWarning size={14} className="shrink-0 text-[var(--warn)]" />
        : <IconFailed size={14} className="shrink-0 text-[var(--err)]" />;

  const borderClass = status === "error" || status === "interrupted"
    ? "border-[var(--err)]/35"
    : status === "blocked"
      ? "border-[var(--warn)]/35"
      : running
        ? "border-[var(--accent)]/40"
        : "border-[var(--border)]";

  return (
    <div className={`min-w-0 max-w-full rounded-xl border bg-[var(--panel)] surface-card ${borderClass}`}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-9 w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-[var(--hover)]/60 cursor-pointer"
      >
        {statusIcon}
        <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--panel-alt)] px-1.5 py-0.5 font-medium text-[var(--text)] ring-1 ring-[var(--border)]">
          <IconFusion size={12} className="text-[var(--accent)]" />
          <span>副手 · {MODE_LABELS[mode] ?? mode}</span>
        </span>
        <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">
          {running && runningStep ? `${runningStep.summary}` : brief.replace(/\s+/g, " ").trim()}
        </span>
        <span className="hidden sm:inline-flex shrink-0 items-center gap-1.5 font-mono text-2xs tabular-nums text-[var(--muted)]">
          <span className="max-w-28 truncate">{model}</span>
          {reused && <span className="rounded-md px-1 py-0.5 bg-[var(--panel-alt)] text-[var(--ok)]">缓存复用</span>}
          {changedFiles.length > 0 && <span>{changedFiles.length} 文件</span>}
          {durationMs !== undefined && <span>{formatSmartDuration(durationMs)}</span>}
        </span>
        <CollapseCaret open={open} />
      </button>

      <Collapse open={open}>
        <div className="space-y-2.5 border-t border-[var(--border)] px-3 py-2.5 text-xs">
          <div>
            <div className="mb-1 text-xs font-medium text-[var(--muted)]">委派简报</div>
            <div className="whitespace-pre-wrap break-words rounded-lg bg-[var(--panel-alt)]/70 px-2.5 py-1.5 text-[var(--text-secondary)]">{brief}</div>
          </div>

          {steps.length > 0 && (
            <div>
              <div className="mb-1 text-xs font-medium text-[var(--muted)]">执行步骤（{steps.length}）</div>
              <div className="max-h-40 space-y-1 overflow-y-auto border-l-2 border-[var(--border)] pl-2.5">
                {steps.map((step) => (
                  <div key={step.key} className="flex items-center gap-1.5 font-mono text-2xs text-[var(--muted)]">
                    {step.status === "running"
                      ? <IconSpinner size={12} className="shrink-0 animate-spin text-[var(--accent)]" />
                      : step.status === "interrupted"
                        ? <IconFailed size={12} className="shrink-0 text-[var(--err)]" />
                        : <IconDone size={12} className="shrink-0 text-[var(--ok)]" />}
                    <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">{step.summary}</span>
                    {step.duration_ms !== undefined && <span className="shrink-0 tabular-nums">{formatSmartDuration(step.duration_ms)}</span>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {summary && (
            <div>
              <div className="mb-1 text-xs font-medium text-[var(--muted)]">副手回执</div>
              <div className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--border)] bg-[var(--panel-alt)]/50 px-2.5 py-1.5 text-[var(--text-secondary)]">{summary}</div>
            </div>
          )}

          {errorText && (
            <div className="rounded-lg border border-[var(--err)]/30 bg-[var(--err-soft)] px-2.5 py-1.5 text-[var(--err)]">{errorText}</div>
          )}

          {(changedFiles.length > 0 || diffArtifactUri || usage) && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)]/70 pt-2 text-2xs text-[var(--muted)] font-mono tabular-nums">
              <div className="flex flex-wrap items-center gap-1.5">
                {changedFiles.slice(0, 6).map((file) => (
                  <span key={`${file.status}:${file.path}`} className="inline-flex items-center gap-1 rounded-md bg-[var(--panel-alt)] px-1.5 py-0.5 text-[var(--text-secondary)]">
                    <IconFile size={12} />
                    <span>{file.status} {file.path}</span>
                  </span>
                ))}
                {changedFiles.length > 6 && <span>+{changedFiles.length - 6}</span>}
                {!changedFiles.length && diffSummary && <span>{diffSummary}</span>}
              </div>
              <div className="flex items-center gap-2">
                {usage && (usage.input_tokens || usage.output_tokens) ? (
                  <span>
                    {formatTokenCount((usage.input_tokens ?? 0) + (usage.output_tokens ?? 0))} tok
                    {usage.cost_usd ? ` · $${usage.cost_usd.toFixed(4)}` : ""}
                  </span>
                ) : null}
                {diffArtifactUri && (
                  <button
                    type="button"
                    onClick={() => void openArtifactInInspector(diffArtifactUri, `副手增量 Diff (${model})`)}
                    className="font-sans text-xs font-medium text-[var(--link)] transition-colors hover:underline cursor-pointer"
                  >
                    查看 Diff
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </Collapse>
    </div>
  );
}
