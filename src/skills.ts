import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { parse } from "yaml";
import { resolveMagpieConfigDir } from "./discovery.js";
import { isForbiddenWorkspacePath } from "./workspace.js";
import type { DiscoveredSkill } from "./types.js";

const MAX_SKILL_BYTES = 256 * 1024;
const MAX_SKILL_BODY = 16000;
const skillCache = new Map<string, { at: number; skills: DiscoveredSkill[] }>();

const WORKSPACE_SKILL_ROOTS = [
  [".tomia/skills", ".tomia"],
  [".agents/skills", ".agents"],
  [".claude/skills", ".claude"],
  [".codex/skills", ".codex"],
  [".pi/agent/skills", ".pi"],
] as const;

export function globalSkillDirs(home = homedir(), xdgConfigHome = process.env.XDG_CONFIG_HOME): string[] {
  const candidates = [
    resolve(home, ".agents/skills"),
    resolve(home, ".claude/skills"),
    resolve(home, ".codex/skills"),
    resolve(home, ".pi/agent/skills"),
    resolve(resolveMagpieConfigDir(home, xdgConfigHome), "library/skills"),
  ];
  return dedupeExistingDirs(candidates);
}

export function workspaceSkillDirs(cwd: string): string[] {
  if (!cwd || !existsSync(cwd)) return [];
  const root = safeRealpath(cwd);
  return dedupeExistingDirs(WORKSPACE_SKILL_ROOTS.map(([rel]) => join(root, rel)));
}

export function collectSessionSkillDirs(cwd?: string, options?: { home?: string; xdgConfigHome?: string }): string[] {
  return dedupeExistingDirs([
    ...(cwd ? workspaceSkillDirs(cwd) : []),
    ...globalSkillDirs(options?.home, options?.xdgConfigHome),
  ]);
}

const GLOBAL_SKILL_FORBIDDEN_PREFIXES = [
  "/System", "/etc", "/private/etc", "/private/var", "/var", "/proc", "/sys", "/dev",
];

const GLOBAL_SKILL_FORBIDDEN_HOME_DIRS = [".ssh", ".gnupg", ".aws", ".kube"];

function isForbiddenGlobalSkillPath(target: string, home = homedir()): boolean {
  const real = safeRealpath(target);
  const realHome = safeRealpath(home);
  if (GLOBAL_SKILL_FORBIDDEN_PREFIXES.some((prefix) => real === prefix || real.startsWith(`${prefix}${sep}`))) return true;
  return GLOBAL_SKILL_FORBIDDEN_HOME_DIRS.some((dir) => {
    const blocked = join(realHome, dir);
    return real === blocked || real.startsWith(`${blocked}${sep}`);
  });
}

export function syncSkillLinks(targetSkillsDir: string, sourceDirs: string[], home = homedir()): void {
  mkdirSync(targetSkillsDir, { recursive: true, mode: 0o700 });
  const desired = new Map<string, string>();
  for (const base of sourceDirs) {
    if (!existsSync(base)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(base, { withFileTypes: true })
        .filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()))
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const dirName of entries) {
      if (desired.has(dirName)) continue;
      const entryPath = join(base, dirName);
      const skillFile = join(entryPath, "SKILL.md");
      if (!existsSync(skillFile)) continue;
      try {
        const realDir = realpathSync(entryPath);
        const realFile = realpathSync(skillFile);
        if (isForbiddenGlobalSkillPath(realDir, home) || isForbiddenGlobalSkillPath(realFile, home)) continue;
        desired.set(dirName, realDir);
      } catch {
        continue;
      }
    }
  }
  let existing: string[] = [];
  try {
    existing = readdirSync(targetSkillsDir);
  } catch {
    existing = [];
  }
  for (const name of existing) {
    const linkPath = join(targetSkillsDir, name);
    try {
      const stat = lstatSync(linkPath);
      if (!stat.isSymbolicLink()) continue;
      const target = desired.get(name);
      if (!target || readlinkSync(linkPath) !== target) unlinkSync(linkPath);
    } catch {
      try { unlinkSync(linkPath); } catch { /* best effort */ }
    }
  }
  const linkType = process.platform === "win32" ? "junction" : "dir";
  for (const [name, target] of desired) {
    const linkPath = join(targetSkillsDir, name);
    try {
      lstatSync(linkPath);
      continue;
    } catch {
      try { symlinkSync(target, linkPath, linkType); } catch { /* skip conflicting entry */ }
    }
  }
}

function dedupeExistingDirs(candidates: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    const real = safeRealpath(dir);
    if (seen.has(real)) continue;
    seen.add(real);
    result.push(real);
  }
  return result;
}

function safeRealpath(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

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

function scanSkillDirectory(
  base: string,
  source: DiscoveredSkill["source"],
  found: Map<string, DiscoveredSkill>,
  options: { confineToRoot?: string; home?: string; formatPath: (realFile: string) => string },
): void {
  if (!existsSync(base)) return;
  let entries: string[] = [];
  try {
    entries = readdirSync(base, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()))
      .map((entry) => entry.name);
  } catch {
    return;
  }
  for (const dirName of entries) {
    const skillFile = join(base, dirName, "SKILL.md");
    if (!existsSync(skillFile)) continue;
    try {
      const realFile = realpathSync(skillFile);
      if (options.confineToRoot) {
        if (!realFile.startsWith(`${options.confineToRoot}${sep}`)) continue;
        if (isForbiddenWorkspacePath(realFile)) continue;
      } else if (isForbiddenGlobalSkillPath(realFile, options.home)) {
        continue;
      }
      const size = readFileSync(realFile).length;
      if (size > MAX_SKILL_BYTES) continue;
      const parsed = parseSkillFile(realFile, dirName);
      if (!parsed) continue;
      const key = parsed.name.toLowerCase();
      if (found.has(key)) continue;
      found.set(key, {
        name: parsed.name,
        description: parsed.description,
        path: options.formatPath(realFile),
        source,
        body: parsed.body,
      });
    } catch {
      continue;
    }
  }
}

function formatGlobalPath(realFile: string, home: string): string {
  const realHome = safeRealpath(home);
  if (realFile.startsWith(`${realHome}${sep}`)) {
    return `~/${relative(realHome, realFile).split(sep).join("/")}`;
  }
  return realFile;
}

export function discoverGlobalSkills(options?: { force?: boolean; home?: string; xdgConfigHome?: string }): DiscoveredSkill[] {
  const home = options?.home ?? homedir();
  const xdg = options?.xdgConfigHome ?? process.env.XDG_CONFIG_HOME ?? "";
  const cacheKey = `global:${home}:${xdg}`;
  const cached = skillCache.get(cacheKey);
  if (!options?.force && cached && Date.now() - cached.at < 5000) return cached.skills;
  const found = new Map<string, DiscoveredSkill>();
  for (const dir of globalSkillDirs(home, options?.xdgConfigHome)) {
    scanSkillDirectory(dir, "global", found, { home, formatPath: (realFile) => formatGlobalPath(realFile, home) });
  }
  const skills = [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  skillCache.set(cacheKey, { at: Date.now(), skills });
  return skills;
}

export function discoverWorkspaceSkills(
  cwd: string,
  options?: { force?: boolean; home?: string; xdgConfigHome?: string; includeGlobal?: boolean },
): DiscoveredSkill[] {
  const includeGlobal = options?.includeGlobal !== false;
  if (!existsSync(cwd)) return includeGlobal ? discoverGlobalSkills(options) : [];
  const root = realpathSync(cwd);
  const home = options?.home ?? homedir();
  const xdg = options?.xdgConfigHome ?? process.env.XDG_CONFIG_HOME ?? "";
  const cacheKey = `ws:${root}:${includeGlobal ? `${home}:${xdg}` : "local"}`;
  const cached = skillCache.get(cacheKey);
  if (!options?.force && cached && Date.now() - cached.at < 5000) return cached.skills;
  const found = new Map<string, DiscoveredSkill>();
  for (const [skillsDir, source] of WORKSPACE_SKILL_ROOTS) {
    scanSkillDirectory(join(root, skillsDir), source, found, {
      confineToRoot: root,
      formatPath: (realFile) => relative(root, realFile).split(sep).join("/"),
    });
  }
  if (includeGlobal) {
    for (const dir of globalSkillDirs(home, options?.xdgConfigHome)) {
      scanSkillDirectory(dir, "global", found, { home, formatPath: (realFile) => formatGlobalPath(realFile, home) });
    }
  }
  const skills = [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  skillCache.set(cacheKey, { at: Date.now(), skills });
  return skills;
}
