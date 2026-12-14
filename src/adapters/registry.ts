import type { EngineAdapter } from "../types.js";
import { AcpAdapter } from "./acp.js";
import { AntigravityAdapter } from "./antigravity.js";
import { ClaudeCodeAdapter } from "./claude-code.js";
import { CodexAdapter } from "./codex.js";
import { PiAdapter } from "./pi.js";

export function createAdapters(readArtifact?: (uri: string, options: { offset?: number; limit?: number; grep?: string }) => string): Map<string, EngineAdapter> {
  return new Map<string, EngineAdapter>([
    ["claude-code", new ClaudeCodeAdapter()],
    ["codex", new CodexAdapter()],
    ["pi", new PiAdapter(readArtifact)],
    ["acp", new AcpAdapter()],
    ["antigravity", new AntigravityAdapter()],
  ]);
}
