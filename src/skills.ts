import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { parse } from "yaml";
import { resolveMagpieConfigDir } from "./discovery.js";
import { isForbiddenWorkspacePath } from "./workspace.js";
import type { DiscoveredSkill, DiscoveredSkillOrigin } from "./types.js";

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

function readMagpieLibrarySkillDirs(home: string, xdgConfigHome?: string): string[] {
  const file = resolve(resolveMagpieConfigDir(home, xdgConfigHome), "library.json");
  if (!existsSync(file)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { skills?: unknown }).skills)) return [];
  const dirs: string[] = [];
  for (const item of (parsed as { skills: unknown[] }).skills) {
    if (!item || typeof item !== "object") continue;
    const entry = item as { enabled?: unknown; disabled?: unknown; source?: { kind?: unknown; dir?: unknown } };
    if (entry.enabled === false || entry.disabled === true) continue;
    if (entry.source?.kind !== "folder" || typeof entry.source.dir !== "string" || !entry.source.dir.trim()) continue;
    const rawDir = entry.source.dir.trim();
    const resolvedDir = rawDir.startsWith("~/") ? resolve(home, rawDir.slice(2)) : resolve(rawDir);
    if (!existsSync(resolvedDir) || isForbiddenGlobalSkillPath(resolvedDir, home)) continue;
    dirs.push(resolvedDir);
  }
  return dirs;
}

function globalSkillDirSpecs(home = homedir(), xdgConfigHome = process.env.XDG_CONFIG_HOME): Array<{ dir: string; origin: DiscoveredSkillOrigin }> {
  const magpieSkills = resolve(resolveMagpieConfigDir(home, xdgConfigHome), "library/skills");
  const candidates: Array<{ dir: string; origin: DiscoveredSkillOrigin }> = [
    { dir: magpieSkills, origin: "magpie" },
    ...readMagpieLibrarySkillDirs(home, xdgConfigHome).map((dir) => ({ dir, origin: "magpie" as const })),
    { dir: resolve(home, ".agents/skills"), origin: "agents" },
    { dir: resolve(home, ".claude/skills"), origin: "claude" },
    { dir: resolve(home, ".codex/skills"), origin: "codex" },
    { dir: resolve(home, ".pi/agent/skills"), origin: "pi" },
  ];
  const seen = new Set<string>();
  const result: Array<{ dir: string; origin: DiscoveredSkillOrigin }> = [];
  for (const item of candidates) {
    if (!existsSync(item.dir)) continue;
    const real = safeRealpath(item.dir);
    if (seen.has(real)) continue;
    seen.add(real);
    result.push({ dir: real, origin: item.origin });
  }
  return result;
}

export function globalSkillDirs(home = homedir(), xdgConfigHome = process.env.XDG_CONFIG_HOME): string[] {
  return globalSkillDirSpecs(home, xdgConfigHome).map((item) => item.dir);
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
    const directSkillFile = join(base, "SKILL.md");
    if (existsSync(directSkillFile)) {
      try {
        const realDir = realpathSync(base);
        const realFile = realpathSync(directSkillFile);
        if (!isForbiddenGlobalSkillPath(realDir, home) && !isForbiddenGlobalSkillPath(realFile, home)) {
          const parsed = parseSkillFile(realFile, basename(base));
          const rawName = (parsed?.name || basename(base)).trim();
          const safeName = rawName.replace(/[\\/]/g, "-").replace(/^\.+/, "") || basename(base);
          if (safeName && !desired.has(safeName)) desired.set(safeName, realDir);
        }
      } catch {
        // skip unreadable direct skill directory
      }
      continue;
    }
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

function tryRegisterSkillFile(
  skillFile: string,
  dirName: string,
  source: DiscoveredSkill["source"],
  found: Map<string, DiscoveredSkill>,
  options: { confineToRoot?: string; home?: string; origin?: DiscoveredSkillOrigin; formatPath: (realFile: string) => string },
): void {
  if (!existsSync(skillFile)) return;
  try {
    const realFile = realpathSync(skillFile);
    if (options.confineToRoot) {
      if (!realFile.startsWith(`${options.confineToRoot}${sep}`)) return;
      if (isForbiddenWorkspacePath(realFile)) return;
    } else if (isForbiddenGlobalSkillPath(realFile, options.home)) {
      return;
    }
    const size = readFileSync(realFile).length;
    if (size > MAX_SKILL_BYTES) return;
    const parsed = parseSkillFile(realFile, dirName);
    if (!parsed) return;
    const key = parsed.name.toLowerCase();
    if (found.has(key)) return;
    found.set(key, {
      name: parsed.name,
      description: parsed.description,
      path: options.formatPath(realFile),
      source,
      ...(options.origin ? { origin: options.origin } : {}),
      body: parsed.body,
    });
  } catch {
    // skip unreadable skill file
  }
}

function scanSkillDirectory(
  base: string,
  source: DiscoveredSkill["source"],
  found: Map<string, DiscoveredSkill>,
  options: { confineToRoot?: string; home?: string; origin?: DiscoveredSkillOrigin; formatPath: (realFile: string) => string },
): void {
  if (!existsSync(base)) return;
  const directSkillFile = join(base, "SKILL.md");
  if (existsSync(directSkillFile)) {
    tryRegisterSkillFile(directSkillFile, basename(base), source, found, options);
    return;
  }
  let entries: string[] = [];
  try {
    entries = readdirSync(base, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()))
      .map((entry) => entry.name);
  } catch {
    return;
  }
  for (const dirName of entries) {
    tryRegisterSkillFile(join(base, dirName, "SKILL.md"), dirName, source, found, options);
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
  for (const { dir, origin } of globalSkillDirSpecs(home, options?.xdgConfigHome)) {
    scanSkillDirectory(dir, "global", found, { home, origin, formatPath: (realFile) => formatGlobalPath(realFile, home) });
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
    for (const { dir, origin } of globalSkillDirSpecs(home, options?.xdgConfigHome)) {
      scanSkillDirectory(dir, "global", found, { home, origin, formatPath: (realFile) => formatGlobalPath(realFile, home) });
    }
  }
  const skills = [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  skillCache.set(cacheKey, { at: Date.now(), skills });
  return skills;
}
