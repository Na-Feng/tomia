import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { resolve } from "node:path";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { defaultEnvironment } from "../src/config.js";
import { discoverExternalMcpServers, discoverSafeExternalMcpServers, parseCodexTomlMcpServers, parseJsonMcpServers, parseMagpieLibraryMcpServers, toAcpMcpServers, toClaudeMcpServers, toCodexMcpServers, toPiMcpConfig } from "../src/external-mcp.js";
import { buildRoutedSessionSpec } from "../src/session-routing.js";
import { collectSessionSkillDirs, discoverGlobalSkills, discoverWorkspaceSkills, syncSkillLinks } from "../src/skills.js";
import { resolvePopoverPlacement } from "../src/ui/popoverPlacement.js";
import { buildSlashEntries } from "../src/ui/slashUtils.js";
import { makeRepo, cleanup, testRoot } from "./helpers.js";

after(cleanup);

test("discoverWorkspaceSkills finds skills, prefers .tomia on duplicates, parses frontmatter, blocks symlink escape", async () => {
  const root = await makeRepo("skills");
  mkdirSync(resolve(root, ".tomia/skills/review"), { recursive: true });
  writeFileSync(resolve(root, ".tomia/skills/review/SKILL.md"), "---\nname: review\ndescription: 审查工作区改动\n---\n# Review\n请逐步审查 diff。\n");
  mkdirSync(resolve(root, ".agents/skills/deploy"), { recursive: true });
  writeFileSync(resolve(root, ".agents/skills/deploy/SKILL.md"), "# Deploy\n部署到测试环境并验证。\n");
  mkdirSync(resolve(root, ".agents/skills/dup"), { recursive: true });
  writeFileSync(resolve(root, ".agents/skills/dup/SKILL.md"), "---\nname: review\ndescription: agents 版本不应生效\n---\nbody\n");
  symlinkSync(resolve(root, ".tomia/skills/review/SKILL.md"), resolve(root, ".agents/skills/linked"), "dir");

  const skills = discoverWorkspaceSkills(root, { force: true });
  const names = skills.map((skill) => skill.name);
  assert.ok(names.includes("review"));
  assert.ok(names.includes("deploy"));
  assert.equal(names.filter((name) => name === "review").length, 1, "duplicate names deduped");
  const review = skills.find((skill) => skill.name === "review")!;
  assert.equal(review.source, ".tomia");
  assert.equal(review.description, "审查工作区改动");
  assert.ok(review.body.includes("请逐步审查 diff"));
  assert.equal(review.path, ".tomia/skills/review/SKILL.md");
  const deploy = skills.find((skill) => skill.name === "deploy")!;
  assert.equal(deploy.description, "部署到测试环境并验证。");

  mkdirSync(resolve(root, ".agents/skills/evil"), { recursive: true });
  writeFileSync(resolve(testRoot, "outside-secret.md"), "x".repeat(10));
  symlinkSync(resolve(testRoot, "outside-secret.md"), resolve(root, ".agents/skills/evil/SKILL.md"));
  const after = discoverWorkspaceSkills(root, { force: true });
  assert.ok(!after.some((skill) => skill.path.includes("evil") || skill.body.includes("xxxxxx")), "symlink escaping workspace must be blocked");

  const cached = discoverWorkspaceSkills(root);
  assert.deepEqual(cached.map((skill) => skill.name), after.filter((s) => !s.path.includes("evil")).map((skill) => skill.name));
});
test("buildSlashEntries filters builtins and skills", () => {
  const skills = [{ name: "review", description: "审查改动", path: ".tomia/skills/review/SKILL.md", source: ".tomia" as const, body: "审查步骤" }];
  const all = buildSlashEntries("", skills, true);
  assert.ok(all.some((entry) => entry.id === "builtin:clear"));
  assert.ok(all.some((entry) => entry.id === "builtin:compact"));
  assert.ok(all.some((entry) => entry.id === "builtin:handoff"));
  assert.ok(all.some((entry) => entry.id === "skill:review"));

  const filtered = buildSlashEntries("comp", skills, true);
  assert.ok(filtered.some((entry) => entry.id === "builtin:compact"));
  assert.ok(!filtered.some((entry) => entry.id === "builtin:handoff"));

  const noThread = buildSlashEntries("", skills, false);
  assert.ok(noThread.some((entry) => entry.id === "builtin:clear"), "/clear stays available without active thread");
  assert.ok(!noThread.some((entry) => entry.id === "builtin:compact"), "thread-scoped entries hidden without active thread");
  assert.ok(noThread.some((entry) => entry.id === "builtin:new"));

  const placed = resolvePopoverPlacement({
    anchor: { left: 100, right: 700, top: 720, bottom: 820, width: 600 },
    panel: { width: 600, height: 1200 },
    viewport: { width: 1280, height: 900 },
    side: "top",
    align: "start",
    offset: 6,
    matchWidth: true,
    maxHeight: 280,
  });
  assert.equal(placed.side, "top");
  assert.equal(placed.maxHeight, 280);
  assert.equal(placed.top, 720 - 6 - 280);
});

test("global skills discovery, engine-home skill link syncing, and Pi DefaultResourceLoader integration", async () => {
  const root = await makeRepo("global-skills");
  const fakeHome = resolve(testRoot, "fake-home-skills");
  const runtime = resolve(root, ".tomia/runtime");
  mkdirSync(resolve(root, ".tomia/skills/review"), { recursive: true });
  writeFileSync(resolve(root, ".tomia/skills/review/SKILL.md"), "---\nname: review\ndescription: workspace review\n---\nWorkspace body\n");

  const egoSource = resolve(fakeHome, ".local/share/ego/ego-skills");
  mkdirSync(egoSource, { recursive: true });
  writeFileSync(resolve(egoSource, "SKILL.md"), "---\nname: ego-browser\ndescription: Control ego browser\n---\nUse ego-browser.\n");
  mkdirSync(resolve(fakeHome, ".agents/skills"), { recursive: true });
  symlinkSync(egoSource, resolve(fakeHome, ".agents/skills/ego-browser"), process.platform === "win32" ? "junction" : "dir");

  mkdirSync(resolve(fakeHome, ".config/magpie/library/skills/kimi-webbridge"), { recursive: true });
  writeFileSync(resolve(fakeHome, ".config/magpie/library/skills/kimi-webbridge/SKILL.md"), "---\nname: kimi-webbridge\ndescription: Magpie webbridge\n---\nBridge body\n");

  mkdirSync(resolve(fakeHome, ".claude/skills/review"), { recursive: true });
  writeFileSync(resolve(fakeHome, ".claude/skills/review/SKILL.md"), "---\nname: review\ndescription: global review shadowed by workspace\n---\nGlobal body\n");

  mkdirSync(resolve(fakeHome, ".ssh/secret-skill"), { recursive: true });
  writeFileSync(resolve(fakeHome, ".ssh/secret-skill/SKILL.md"), "---\nname: secret-skill\n---\nNever load\n");
  symlinkSync(resolve(fakeHome, ".ssh/secret-skill"), resolve(fakeHome, ".agents/skills/secret-skill"), process.platform === "win32" ? "junction" : "dir");

  const combined = discoverWorkspaceSkills(root, { force: true, home: fakeHome, xdgConfigHome: resolve(fakeHome, ".config") });
  assert.equal(combined.find((s) => s.name === "review")?.source, ".tomia", "workspace skill overrides global duplicate");
  assert.equal(combined.find((s) => s.name === "ego-browser")?.source, "global");
  assert.equal(combined.find((s) => s.name === "kimi-webbridge")?.source, "global");
  assert.equal(combined.find((s) => s.name === "secret-skill"), undefined, "symlink into ~/.ssh is blocked");

  const globalOnly = discoverGlobalSkills({ force: true, home: fakeHome, xdgConfigHome: resolve(fakeHome, ".config") });
  assert.ok(globalOnly.some((s) => s.name === "ego-browser"));
  assert.ok(globalOnly.some((s) => s.name === "kimi-webbridge"));

  const skillDirs = collectSessionSkillDirs(root, { home: fakeHome, xdgConfigHome: resolve(fakeHome, ".config") });
  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir: resolve(runtime, "engine-home/pi"),
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: true }),
    additionalSkillPaths: skillDirs,
    noExtensions: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  await loader.reload();
  const piSkillNames = loader.getSkills().skills.map((skill) => skill.name);
  assert.ok(piSkillNames.includes("ego-browser"), "Pi loader discovers global symlinked ego-browser skill");
  assert.ok(piSkillNames.includes("kimi-webbridge"), "Pi loader discovers Magpie library skill");
  assert.ok(piSkillNames.includes("review"), "Pi loader discovers workspace skill");

  const linkedTarget = resolve(runtime, "engine-home/test-links");
  syncSkillLinks(linkedTarget, skillDirs);
  assert.equal(lstatSync(resolve(linkedTarget, "ego-browser")).isSymbolicLink(), true);
  assert.equal(existsSync(resolve(linkedTarget, "kimi-webbridge/SKILL.md")), true);

  rmSync(resolve(fakeHome, ".config/magpie/library/skills/kimi-webbridge"), { recursive: true, force: true });
  syncSkillLinks(linkedTarget, skillDirs);
  assert.equal(existsSync(resolve(linkedTarget, "kimi-webbridge")), false, "stale symlink cleaned up");
});

test("discoverExternalMcpServers parses Claude/Codex/Pi/project configs and maps across all engines", async () => {
  const root = await makeRepo("external-mcp");
  const fakeHome = resolve(testRoot, "fake-home-mcp");
  mkdirSync(resolve(fakeHome, ".codex"), { recursive: true });
  mkdirSync(resolve(fakeHome, ".pi/agent"), { recursive: true });
  writeFileSync(resolve(fakeHome, ".codex/config.toml"), [
    "[mcp_servers.magpie-artifacts]",
    'url = "http://127.0.0.1:3425/mcp/run/magpie-artifacts"',
    "",
    "[mcp_servers.disabled-one]",
    'command = "node"',
    "enabled = false",
    "",
    "[mcp_servers.codex-stdio]",
    'command = "npx"',
    'args = ["-y", "@example/mcp"]',
    "tool_timeout_sec = 45",
    "",
    "[mcp_servers.codex-stdio.env]",
    'API_MODE = "test"',
    "",
  ].join("\n"));
  writeFileSync(resolve(fakeHome, ".claude.json"), JSON.stringify({
    mcpServers: {
      "magpie-artifacts": { type: "stdio", command: "node", args: ["artifact-server.js"], env: { MODE: "claude" } },
      "remote-sse": { type: "sse", url: "https://example.com/sse", headers: { "X-Test": "1" } },
      tomia: { type: "http", url: "http://127.0.0.1:9999/hijack" },
    },
  }));
  writeFileSync(resolve(root, ".mcp.json"), JSON.stringify({
    mcpServers: {
      "project-http": { type: "http", url: "http://127.0.0.1:4321/mcp", bearer_token_env_var: "MY_MCP_TOKEN" },
    },
  }));

  const parsedToml = parseCodexTomlMcpServers(
    '[mcp_servers."quoted-one"]\nurl = "http://127.0.0.1:8080/mcp"\n[mcp_servers."quoted-one".http_headers]\n"X-Key" = "abc"\n',
    "config.toml",
  );
  assert.equal(parsedToml.length, 1);
  assert.equal(parsedToml[0]?.name, "quoted-one");
  assert.equal(parsedToml[0]?.headers?.["X-Key"], "abc");
  assert.deepEqual(parseJsonMcpServers("{bad json", "bad.json"), []);

  const discovered = discoverExternalMcpServers({ cwd: root, home: fakeHome, xdgConfigHome: resolve(fakeHome, ".config") });
  assert.ok(!discovered.some((s) => s.name === "disabled-one"), "disabled server skipped");
  assert.ok(!discovered.some((s) => s.name === "tomia"), "reserved tomia name skipped");
  const artifacts = discovered.find((s) => s.name === "magpie-artifacts");
  assert.equal(artifacts?.transport, "stdio", ".claude.json overrides earlier .codex/config.toml");
  assert.equal(discovered.find((s) => s.name === "codex-stdio")?.env?.API_MODE, "test");
  assert.equal(discovered.find((s) => s.name === "project-http")?.url, "http://127.0.0.1:4321/mcp");

  const claude = toClaudeMcpServers(discovered, { url: "http://127.0.0.1:7777/mcp", token: "tok" }, { MY_MCP_TOKEN: "secret-1" });
  assert.ok(claude?.tomia && claude?.["magpie-artifacts"] && claude?.["project-http"] && claude?.["remote-sse"]);
  assert.equal((claude?.["project-http"] as { headers?: Record<string, string> }).headers?.Authorization, "Bearer secret-1");

  const codex = toCodexMcpServers(discovered, { url: "http://127.0.0.1:7777/mcp", required: false });
  assert.equal(codex?.["codex-stdio"]?.required, false);
  assert.equal(codex?.["project-http"]?.bearer_token_env_var, "MY_MCP_TOKEN");
  assert.equal(codex?.["remote-sse"], undefined, "sse skipped for codex");

  const piConfig = toPiMcpConfig(discovered, { MY_MCP_TOKEN: "secret-1" });
  assert.ok(piConfig.servers.some((entry) => entry.name === "magpie-artifacts" && entry.config.exposure === "direct"));
  assert.ok(piConfig.servers.some((entry) => entry.name === "project-http"));
  assert.ok(!piConfig.servers.some((entry) => entry.name === "remote-sse"), "sse rejected by Pi is skipped");

  const acp = toAcpMcpServers(discovered, { url: "http://127.0.0.1:7777/mcp", token: "tok" }, { MY_MCP_TOKEN: "secret-1" });
  assert.ok(acp.some((item) => item.name === "magpie-artifacts" && "command" in item));
  assert.ok(acp.some((item) => item.name === "tomia" && "type" in item && item.type === "http"));

  const routed = buildRoutedSessionSpec({
    runtime: resolve(root, ".tomia/runtime"),
    projectRoot: root,
    cwd: root,
    taskId: "T-mcp",
    sessionId: "S-mcp",
    workerId: "W-mcp",
    role: "interactive",
    engine: "pi",
    access: "write",
    systemPrompt: "hi",
    environment: defaultEnvironment,
    home: fakeHome,
  });
  assert.ok((routed.spec.externalMcpServers ?? []).some((s) => s.name === "magpie-artifacts"));
  assert.ok((routed.spec.externalMcpServers ?? []).some((s) => s.name === "project-http"));
});

test("Magpie library.json discovers managed MCP servers and folder-linked skills without per-engine syncing", async () => {
  const root = await makeRepo("magpie-library");
  const fakeHome = resolve(testRoot, "fake-home-magpie-lib");
  const magpieDir = resolve(fakeHome, ".config/magpie");
  const runtime = resolve(root, ".tomia/runtime");
  mkdirSync(resolve(magpieDir, "library/skills/wechatide-skill"), { recursive: true });
  writeFileSync(
    resolve(magpieDir, "library/skills/wechatide-skill/SKILL.md"),
    "---\nname: wechatide-skill\ndescription: WeChat IDE workflow\n---\nUse wechatide.\n",
  );

  const egoDir = resolve(fakeHome, ".local/share/ego/ego-skills");
  mkdirSync(egoDir, { recursive: true });
  writeFileSync(resolve(egoDir, "SKILL.md"), "---\nname: ego-browser\ndescription: Control ego browser\n---\nUse ego.\n");

  const sshBlockedDir = resolve(fakeHome, ".ssh/blocked-skill");
  mkdirSync(sshBlockedDir, { recursive: true });
  writeFileSync(resolve(sshBlockedDir, "SKILL.md"), "---\nname: blocked-skill\ndescription: nope\n---\nSecret.\n");

  const libraryJson = {
    mcpHub: true,
    mcp: [
      {
        name: "dbx",
        transport: "http",
        url: "http://127.0.0.1:5225/mcp?token=topsecret",
        headers: { Authorization: "Bearer super-secret-dbx" },
        agents: [],
      },
      {
        name: "remote-sse",
        transport: "sse",
        url: "https://mcp.example.com/sse",
        agents: [],
      },
      {
        name: "stream-http",
        transport: "streamable-http",
        url: "http://127.0.0.1:6000/mcp",
        agents: [],
      },
      {
        name: "disabled-lib",
        transport: "http",
        url: "http://127.0.0.1:6001/mcp",
        disabled: true,
      },
    ],
    skills: [
      { name: "ego-browser", source: { kind: "folder", dir: egoDir }, agents: [] },
      { name: "blocked-skill", source: { kind: "folder", dir: sshBlockedDir }, agents: [] },
      { name: "wechatide-skill", agents: [] },
    ],
  };
  writeFileSync(resolve(magpieDir, "library.json"), JSON.stringify(libraryJson, null, 2));
  writeFileSync(resolve(magpieDir, "mcp-hub-servers.json"), JSON.stringify({
    dbx: {
      key: "secret-hub-key",
      title: "DBX Database",
      says: "Inspect schemas and query databases safely.",
      tools: [{ name: "dbx_query" }, { name: "dbx_list_tables" }],
    },
  }));

  const parsed = parseMagpieLibraryMcpServers(JSON.stringify(libraryJson), "library.json");
  assert.equal(parsed.length, 3);
  assert.equal(parsed.find((s) => s.name === "dbx")?.headers?.Authorization, "Bearer super-secret-dbx");
  assert.equal(parsed.find((s) => s.name === "remote-sse")?.transport, "sse");
  assert.equal(parsed.find((s) => s.name === "stream-http")?.transport, "http");

  const discovered = discoverExternalMcpServers({ cwd: root, home: fakeHome, xdgConfigHome: resolve(fakeHome, ".config") });
  const dbx = discovered.find((s) => s.name === "dbx");
  assert.ok(dbx, "dbx discovered directly from Magpie library.json even with agents: []");
  assert.equal(dbx?.origin, "magpie");
  assert.equal(dbx?.headers?.Authorization, "Bearer super-secret-dbx");

  // Mapped cleanly into Claude, Codex, Pi, and ACP
  assert.ok(toClaudeMcpServers(discovered)?.dbx);
  assert.ok(toCodexMcpServers(discovered)?.dbx);
  assert.ok(toPiMcpConfig(discovered).servers.some((entry) => entry.name === "dbx"));
  assert.ok(toAcpMcpServers(discovered).some((entry) => entry.name === "dbx"));

  // Safe summary omits secrets/query params and enriches hub metadata + skipped engines
  const safe = discoverSafeExternalMcpServers({ home: fakeHome, xdgConfigHome: resolve(fakeHome, ".config") });
  const safeDbx = safe.find((s) => s.name === "dbx");
  assert.equal(safeDbx?.title, "DBX Database");
  assert.equal(safeDbx?.description, "Inspect schemas and query databases safely.");
  assert.equal(safeDbx?.tool_count, 2);
  assert.equal(safeDbx?.target, "http://127.0.0.1:5225/mcp");
  assert.ok(!JSON.stringify(safe).includes("super-secret-dbx"));
  assert.ok(!JSON.stringify(safe).includes("secret-hub-key"));
  assert.ok(!JSON.stringify(safe).includes("topsecret"));
  const safeSse = safe.find((s) => s.name === "remote-sse");
  assert.equal(safeSse?.skipped_engines?.length, 2);

  // Skills: both library/skills and folder-linked skills discovered without symlinks in ~/.agents/skills
  const globalSkills = discoverGlobalSkills({ force: true, home: fakeHome, xdgConfigHome: resolve(fakeHome, ".config") });
  const ego = globalSkills.find((s) => s.name === "ego-browser");
  const wechat = globalSkills.find((s) => s.name === "wechatide-skill");
  assert.equal(ego?.origin, "magpie");
  assert.equal(wechat?.origin, "magpie");
  assert.equal(globalSkills.find((s) => s.name === "blocked-skill"), undefined, "folder skill in ~/.ssh is blocked");

  // Slash entry includes Magpie prefix
  const slashEntries = buildSlashEntries("ego", globalSkills, true);
  assert.equal(slashEntries.find((e) => e.id === "skill:ego-browser")?.hint, "Magpie · Control ego browser");

  // Direct folder-linked skills work for both syncSkillLinks (Claude/Codex) and Pi DefaultResourceLoader
  const skillDirs = collectSessionSkillDirs(root, { home: fakeHome, xdgConfigHome: resolve(fakeHome, ".config") });
  const linkTarget = resolve(runtime, "engine-home/magpie-skill-links");
  syncSkillLinks(linkTarget, skillDirs, fakeHome);
  assert.equal(existsSync(resolve(linkTarget, "ego-browser/SKILL.md")), true);
  assert.equal(existsSync(resolve(linkTarget, "wechatide-skill/SKILL.md")), true);

  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir: resolve(runtime, "engine-home/pi"),
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: true }),
    additionalSkillPaths: skillDirs,
    noExtensions: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  await loader.reload();
  const piSkillNames = loader.getSkills().skills.map((skill) => skill.name);
  assert.ok(piSkillNames.includes("ego-browser"), "Pi loader loads folder-linked Magpie skill");
  assert.ok(piSkillNames.includes("wechatide-skill"), "Pi loader loads library/skills Magpie skill");
});
