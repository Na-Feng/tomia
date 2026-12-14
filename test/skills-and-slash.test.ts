import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { resolve } from "node:path";
import { discoverWorkspaceSkills } from "../src/skills.js";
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
  assert.ok(all.some((entry) => entry.id === "builtin:compact"));
  assert.ok(all.some((entry) => entry.id === "builtin:handoff"));
  assert.ok(all.some((entry) => entry.id === "skill:review"));

  const filtered = buildSlashEntries("comp", skills, true);
  assert.ok(filtered.some((entry) => entry.id === "builtin:compact"));
  assert.ok(!filtered.some((entry) => entry.id === "builtin:handoff"));

  const noThread = buildSlashEntries("", skills, false);
  assert.ok(!noThread.some((entry) => entry.id === "builtin:compact"), "thread-scoped entries hidden without active thread");
  assert.ok(noThread.some((entry) => entry.id === "builtin:new"));
});
