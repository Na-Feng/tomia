import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parse } from "yaml";
import { isForbiddenWorkspacePath } from "./workspace.js";
import type { DiscoveredSkill } from "./types.js";

const MAX_SKILL_BYTES = 256 * 1024;
const MAX_SKILL_BODY = 16000;
const skillCache = new Map<string, { at: number; skills: DiscoveredSkill[] }>();

function parseSkillFile(file: string, dirName: string): { name: string; description: string; body: string } | undefined {
  const raw = readFileSync(file, "utf8");
  let name = dirName;
  let description = "";
  let body = raw;
  if (raw.startsWith("---\n")) {
    const end = raw.indexOf("\n---", 4);
    if (end > 0) {
      try {
        const meta = parse(raw.slice(4, end)) as Record<string, unknown> | null;
        if (meta && typeof meta.name === "string" && meta.name.trim()) name = meta.name.trim();
        if (meta && typeof meta.description === "string") description = meta.description.trim();
      } catch {
        name = dirName;
      }
      body = raw.slice(end + 4).replace(/^\s*\n/, "");
    }
  }
  if (!description) {
    description = body.split("\n").map((line) => line.trim()).find((line) => line.length > 0 && !line.startsWith("#")) ?? "";
  }
  return { name, description: description.slice(0, 140), body: body.trim().slice(0, MAX_SKILL_BODY) };
}

export function discoverWorkspaceSkills(cwd: string, options?: { force?: boolean }): DiscoveredSkill[] {
  if (!existsSync(cwd)) return [];
  const root = realpathSync(cwd);
  const cached = skillCache.get(root);
  if (!options?.force && cached && Date.now() - cached.at < 5000) return cached.skills;
  const found = new Map<string, DiscoveredSkill>();
  for (const [skillsDir, source] of [[".tomia/skills", ".tomia"], [".agents/skills", ".agents"]] as const) {
    const base = join(root, skillsDir);
    if (!existsSync(base)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(base, { withFileTypes: true }).filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const dirName of entries) {
      const skillFile = join(base, dirName, "SKILL.md");
      if (!existsSync(skillFile)) continue;
      try {
        const realFile = realpathSync(skillFile);
        if (!realFile.startsWith(`${root}${sep}`) || isForbiddenWorkspacePath(realFile)) continue;
        const size = readFileSync(realFile).length;
        if (size > MAX_SKILL_BYTES) continue;
        const parsed = parseSkillFile(realFile, dirName);
        if (!parsed) continue;
        const key = parsed.name.toLowerCase();
        if (found.has(key)) continue;
        found.set(key, {
          name: parsed.name,
          description: parsed.description,
          path: relative(root, realFile).split(sep).join("/"),
          source,
          body: parsed.body,
        });
      } catch {
        continue;
      }
    }
  }
  const skills = [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  skillCache.set(root, { at: Date.now(), skills });
  return skills;
}
