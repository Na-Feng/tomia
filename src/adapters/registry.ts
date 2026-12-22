import type { EngineAdapter } from "../types.js";
import { AcpAdapter } from "./acp.js";
import { AntigravityAdapter } from "./antigravity.js";
import { ClaudeCodeAdapter } from "./claude-code.js";
import { CodexAdapter } from "./codex.js";
import { PiProcessAdapter } from "./pi-process.js";

export function createAdapters(readArtifact?: (uri: string, options: { offset?: number; limit?: number; grep?: string }) => string): Map<string, EngineAdapter> {
  return new Map<string, EngineAdapter>([
    ["claude-code", new ClaudeCodeAdapter()],
    ["codex", new CodexAdapter()],
    ["pi", new PiProcessAdapter(readArtifact)],
    ["acp", new AcpAdapter()],
    ["antigravity", new AntigravityAdapter()],
  ]);
}
