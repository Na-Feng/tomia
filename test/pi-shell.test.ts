import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { buildPiShellEnv, createPiBashTool, createPiShellOperations } from "../src/adapters/pi-shell.js";
import { buildWorkerEnvironment } from "../src/session-env.js";
import { defaultEnvironment } from "../src/config.js";
import { cleanup, testRoot } from "./helpers.js";

test("pi shell env uses the session home and strips daemon control variables", () => {
  const env = buildPiShellEnv({ HOME: "/tmp/tomia-home", TOMIA_AGENT_DIR: "/tmp/agent" }, {
    PATH: "/usr/bin:/bin",
    HOME: "/Users/host",
    TOMIA_DATA_DIR: "/real-daemon-runtime",
    TOMIA_WEB_TOKEN: "secret",
    ELECTRON_RUN_AS_NODE: "1",
    KEEP_ME: "yes",
  });
  assert.equal(env.HOME, "/tmp/tomia-home");
  assert.equal(env.TOMIA_AGENT_DIR, "/tmp/agent");
  assert.equal(env.KEEP_ME, "yes");
  assert.equal(env.PATH, "/usr/bin:/bin");
  assert.equal(env.TOMIA_DATA_DIR, undefined);
  assert.equal(env.TOMIA_WEB_TOKEN, undefined);
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
});

test("buildWorkerEnvironment preserves host HOME and git/ssh env while isolating engine homes and stripping daemon secrets", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/Users/host",
    SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
    GH_TOKEN: "gh-test-token",
    ANTHROPIC_API_KEY: "sk-ant-test",
    TOMIA_WEB_TOKEN: "daemon-secret",
    TOMIA_DATA_DIR: "/real-daemon",
    ELECTRON_RUN_AS_NODE: "1",
  };
  const homes = { claude: "/proj/.tomia/runtime/engine-home/claude", codex: "/proj/.tomia/runtime/engine-home/codex", pi: "/proj/.tomia/runtime/engine-home/pi" };
  const codexEnv = buildWorkerEnvironment({
    environment: defaultEnvironment,
    runtime: "/proj/.tomia/runtime",
    homes,
    projectRoot: "/proj",
    taskId: "T-1",
    engine: "codex",
    baseEnv,
  });
  assert.equal(codexEnv.HOME, "/Users/host");
  assert.equal(codexEnv.SSH_AUTH_SOCK, "/tmp/ssh-agent.sock");
  assert.equal(codexEnv.GH_TOKEN, "gh-test-token");
  assert.equal(codexEnv.CLAUDE_CONFIG_DIR, homes.claude);
  assert.equal(codexEnv.CODEX_HOME, homes.codex);
  assert.equal(codexEnv.TOMIA_AGENT_DIR, homes.pi);
  assert.equal(codexEnv.TOMIA_WEB_TOKEN, undefined);
  assert.equal(codexEnv.TOMIA_DATA_DIR, undefined);
  assert.equal(codexEnv.ELECTRON_RUN_AS_NODE, undefined);

  const agyEnv = buildWorkerEnvironment({
    environment: defaultEnvironment,
    runtime: "/proj/.tomia/runtime",
    homes,
    projectRoot: "/proj",
    taskId: "T-1",
    engine: "antigravity",
    baseEnv,
  });
  assert.equal(agyEnv.HOME, "/Users/host");
  assert.equal(agyEnv.SSH_AUTH_SOCK, "/tmp/ssh-agent.sock");
  assert.equal(agyEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(agyEnv.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(agyEnv.TOMIA_WEB_TOKEN, undefined);
});

test("pi shell operations stream output and enforce the default timeout", async () => {
  mkdirSync(testRoot, { recursive: true });
  const ops = createPiShellOperations(0.2);
  let output = "";
  const result = await ops.exec("printf hello", testRoot, { onData: (chunk) => { output += chunk.toString(); }, env: { PATH: process.env.PATH ?? "" } });
  assert.equal(result.exitCode, 0);
  assert.equal(output, "hello");
  const started = Date.now();
  await assert.rejects(
    ops.exec("sleep 2", testRoot, { onData: () => undefined, env: { PATH: process.env.PATH ?? "" } }),
    /^Error: timeout:0\.2$/,
  );
  assert.ok(Date.now() - started < 1500);
});

test("pi bash tool executes with sanitized session environment", async () => {
  mkdirSync(testRoot, { recursive: true });
  const previous = {
    dataDir: process.env.TOMIA_DATA_DIR,
    webToken: process.env.TOMIA_WEB_TOKEN,
    electron: process.env.ELECTRON_RUN_AS_NODE,
  };
  process.env.TOMIA_DATA_DIR = "/real-daemon-runtime";
  process.env.TOMIA_WEB_TOKEN = "daemon-secret";
  process.env.ELECTRON_RUN_AS_NODE = "1";
  try {
    const tool = createPiBashTool(testRoot, { PATH: process.env.PATH ?? "", HOME: "/tmp/pi-home" });
    const result = await tool.execute("call-1", {
      command: 'printf "%s|%s|%s|%s" "$HOME" "${TOMIA_DATA_DIR:-empty}" "${TOMIA_WEB_TOKEN:-empty}" "${ELECTRON_RUN_AS_NODE:-empty}"',
    }, undefined, undefined, undefined as never);
    const text = result.content?.map((block) => block.type === "text" ? block.text : "").join("") ?? "";
    assert.equal(text, "/tmp/pi-home|empty|empty|empty");
  } finally {
    if (previous.dataDir === undefined) delete process.env.TOMIA_DATA_DIR; else process.env.TOMIA_DATA_DIR = previous.dataDir;
    if (previous.webToken === undefined) delete process.env.TOMIA_WEB_TOKEN; else process.env.TOMIA_WEB_TOKEN = previous.webToken;
    if (previous.electron === undefined) delete process.env.ELECTRON_RUN_AS_NODE; else process.env.ELECTRON_RUN_AS_NODE = previous.electron;
    await cleanup();
  }
});
