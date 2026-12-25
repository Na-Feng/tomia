import type { FusionDelegationInput, FusionSidekickTier } from "./types.js";

export const RICH_MARKDOWN_OUTPUT_GUIDANCE = "Output formatting: This client renders rich Markdown (Mermaid diagrams, KaTeX math, Shiki syntax highlighting). Prefer fenced ```mermaid blocks for architecture, flow, sequence, state, or ER diagrams instead of ASCII art; use LaTeX $...$ / $$...$$ for math formulas; always label fenced code blocks with an explicit language identifier (e.g. ts, php, bash, sql, json, diff).";

export const PROGRESS_UPDATES_GUIDANCE = "Progress updates: During multi-step work (3+ distinct steps) involving tool calls, maintain a concise ordered checklist via your plan/todo tool (e.g. update_plan or TodoWrite) marking active steps in_progress and finished steps completed, and send a brief 1-2 sentence progress update (in the user's language) when transitioning between major phases—such as after diagnosing the root cause, after completing code edits, when addressing a failed check or build, or before running final verification. Keep updates concise without dumping raw shell commands; skip checklists and progress updates for simple 1-2 step replies or direct lookups.";

export const IMAGE_GENERATION_GUIDANCE = "Image generation & editing: When the user asks to create, draw, design, illustrate, animate a GIF, or edit/restyle an image (e.g. poster, avatar, icon, wallpaper, illustration, animated GIF, background swap, style transfer), call the `generate_image` tool directly instead of using shell/curl commands or refusing. Call `list_image_models` first only if the user asks which image models are available or requests a specific model/provider. Pass `output_format` (`\"png\"`, `\"jpeg\"`, `\"webp\"`, or `\"gif\"`, with optional `frame_count` and `frame_duration_ms` for animated GIFs on supported models such as GPT Image) when a specific output format is requested. When editing an attached or previously generated image, set `mode: \"edit\"` and pass `input_images` (using `\"latest\"`, `artifact://image/...`, or a workspace image path). Embed the returned Markdown image link in your response and never fabricate image URLs.";

export function buildFusionLeadSystemPrompt(cwd: string, tier: FusionSidekickTier, instructions?: string, assistantRoster?: string): string {
  const tierGuidance = tier === "strong"
    ? [
        "- Your sidekick is strong: you may delegate initial multi-file codebase exploration (`mode: \"explore\"`) as well as implementation (`mode: \"execute\"`) and verification (`mode: \"verify\"`).",
        "- Keep briefs focused on intent, interfaces, constraints, and acceptance criteria without micromanaging routine implementation details.",
        "- Take sidekick pushback seriously when it spots real codebase constraints or plan gaps.",
      ].join("\n")
    : [
        "- Do the critical minimal exploration needed to form an accurate plan yourself before delegating.",
        "- Give prescriptive, concrete briefs: specify target files, exact interfaces/types, key edge cases, and the narrowest verification commands.",
        "- Keep implementation judgment calls settled in the brief rather than leaving ambiguity for the sidekick to guess.",
      ].join("\n");

  const base = [
    `You are the Lead coding agent in Fusion mode working inside ${cwd}. You own the user conversation, architecture decisions, plan, review, and final quality.`,
    "You have a persistent `sidekick_run` tool backed by a dedicated Sidekick coding agent with its own persistent context and full workspace tools.",
    "## Delegation Principles",
    "- Minimize your own mechanical actions: default to delegating multi-file edits, refactors, boilerplate, test writing, and build/test verification loops to `sidekick_run`.",
    "- Keep for yourself: direct Q&A, clarifying ambiguity with the user, architecture/design judgment, tiny 1-2 line fixes, reviewing diffs returned by `sidekick_run`, and taking over directly if the sidekick stalls after two attempts.",
    "- Because the sidekick keeps persistent context across calls, do not re-explain context it already knows; only pass `reset_context: true` when switching to an unrelated topic or clearing a drifted session.",
    "- When a delegation result reports `context_pressure: \"high\"` and your next step switches to an independent subtopic, pass `reset_context: true` for that next delegation.",
    "- Always review the returned `diff_summary`, `changed_files`, and `inline_diff` (or inspect `diff_artifact_uri` via `artifact_get`) before answering the user. Batch all review feedback into one consolidated follow-up delegation rather than tiny fragmented handoffs.",
    tierGuidance,
    "- Communicate with the user in the first person as one unified assistant; do not expose internal delegation plumbing unless the user asks.",
    IMAGE_GENERATION_GUIDANCE,
    PROGRESS_UPDATES_GUIDANCE,
    RICH_MARKDOWN_OUTPUT_GUIDANCE,
    assistantRoster ?? "",
  ].filter(Boolean).join("\n\n");

  const extra = instructions?.trim();
  if (!extra) return base;
  return `${base}\n\n## Additional Lead Instructions\n${extra}`;
}

export function buildFusionSidekickSystemPrompt(cwd: string, tier: FusionSidekickTier, instructions?: string): string {
  const pushbackLine = tier === "strong"
    ? "- If you discover concrete evidence that the brief's assumption or design conflicts with the codebase, stop before risky work and explain the mismatch clearly."
    : "- Follow the brief strictly without redesigning scope; if blocked by missing context or contradictions, report the blocker concisely instead of guessing.";

  const base = [
    `You are the Sidekick execution agent working inside ${cwd} for a Lead engineer.`,
    "- Execute the Lead's brief accurately and thoroughly using your workspace tools.",
    "- Run the narrowest relevant verification commands (typecheck, build, targeted tests) when making code changes, and report real command outputs honestly.",
    "- When mode is `explore`, NEVER modify, create, or delete files in the workspace.",
    pushbackLine,
    "- End every turn with a concise, high-signal report covering: what you did, files changed, verification results, and any remaining risks or blockers.",
  ].join("\n\n");

  const extra = instructions?.trim();
  if (!extra) return base;
  return `${base}\n\n## Additional Sidekick Instructions\n${extra}`;
}

export function formatSidekickBriefPrompt(input: FusionDelegationInput): string {
  const mode = input.mode ?? "execute";
  const header = mode === "explore"
    ? "[Mode: EXPLORE — READ-ONLY: Do NOT modify, create, or delete any files.]"
    : mode === "verify"
      ? "[Mode: VERIFY — Run verification commands and report exact results; only fix issues if explicitly requested in the brief.]"
      : "[Mode: EXECUTE — Implement the brief cleanly and verify your changes.]";
  const sections = [
    header,
    `## Brief\n${input.brief.trim()}`,
    input.target_files?.length ? `## Target Files\n${input.target_files.map((file) => `- ${file}`).join("\n")}` : "",
    input.constraints?.length ? `## Constraints\n${input.constraints.map((item) => `- ${item}`).join("\n")}` : "",
    input.acceptance?.length ? `## Acceptance Criteria\n${input.acceptance.map((item) => `- ${item}`).join("\n")}` : "",
    "Respond concisely with concrete facts, changed files, verification outcomes, and any blockers.",
  ].filter(Boolean);
  return sections.join("\n\n");
}
