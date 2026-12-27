import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { request } from "node:http";
import { resolve } from "node:path";
import { Database } from "../src/db.js";
import { CommittedEventBus } from "../src/event-bus.js";
import { Logger } from "../src/log.js";
import { isWithinDirectory, relativeWithinDirectory, shellCommand, socketAddress, isNamedPipe } from "../src/platform.js";
import { runtimePaths } from "../src/paths.js";
import { TomiaClient } from "../src/rpc-client.js";
import { RpcServer } from "../src/rpc-server.js";
import { WebConsole } from "../src/web.js";
import { expandHomePath, isForbiddenWorkspacePath } from "../src/workspace.js";
import { cleanup, testRoot, writePipeline } from "./helpers.js";
import type { Orchestrator } from "../src/orchestrator.js";

after(cleanup);

test("platform path helpers contain posix and windows paths correctly", () => {
  assert.equal(isWithinDirectory("/repo", "/repo", "linux"), true);
  assert.equal(isWithinDirectory("/repo", "/repo/src/a.ts", "linux"), true);
  assert.equal(isWithinDirectory("/repo", "/repo-other/a.ts", "linux"), false);
  assert.equal(isWithinDirectory("/repo", "/outside/a.ts", "linux"), false);
  assert.equal(relativeWithinDirectory("/repo", "/repo/src/a.ts", "linux"), "src/a.ts");

  assert.equal(isWithinDirectory("C:\\Work\\App", "c:\\work\\app\\src\\a.ts", "win32"), true);
  assert.equal(isWithinDirectory("C:\\Work\\App", "C:/Work/App/src/a.ts", "win32"), true);
  assert.equal(isWithinDirectory("C:\\Work\\App", "C:\\Work\\App2\\a.ts", "win32"), false);
  assert.equal(isWithinDirectory("C:\\Work\\App", "D:\\Work\\App\\a.ts", "win32"), false);
  assert.equal(relativeWithinDirectory("C:\\Work\\App", "C:\\Work\\App\\src\\a.ts", "win32"), "src/a.ts");
});

test("RpcServer.close resolves even when the server never listened", async () => {
  const server = new RpcServer(async () => undefined, () => undefined);
  let closed = false;
  void server.close("never-listened").then(() => { closed = true; });
  for (let attempt = 0; attempt < 50 && !closed; attempt++) await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  assert.equal(closed, true);
});

test("platform socket and shell commands use posix or windows forms", () => {
  assert.equal(socketAddress("/tmp/tomia-test", "linux"), "/tmp/tomia-test/tomiad.sock");
  const pipe = socketAddress("C:\\Tomia Data\\Runtime", "win32");
  assert.ok(pipe.startsWith("\\\\.\\pipe\\tomia-"));
  assert.match(pipe, /[a-f0-9]{16}$/);
  assert.equal(isNamedPipe(pipe), true);
  assert.equal(isNamedPipe("\\\\?\\pipe\\tomia-test"), true);
  assert.equal(isNamedPipe("/tmp/tomiad.sock"), false);

  assert.deepEqual(shellCommand("echo ok", "linux"), { file: "/bin/sh", args: ["-c", "echo ok"] });
  const windows = shellCommand("echo ok", "win32");
  assert.ok(/cmd\.exe$/i.test(windows.file));
  assert.deepEqual(windows.args, ["/d", "/s", "/c", "echo ok"]);
});

test("workspace home expansion and windows forbidden paths are enforced", () => {
  assert.equal(expandHomePath("~\\project", "/home/tester"), resolve("/home/tester", "project"));
  assert.match(isForbiddenWorkspacePath("C:\\", "C:\\Users\\me", "win32") ?? "", /禁止绑定/);
  assert.match(isForbiddenWorkspacePath("c:/windows/system32", "C:\\Users\\me", "win32") ?? "", /禁止绑定/);
  assert.match(isForbiddenWorkspacePath("C:\\Users\\me\\.ssh", "C:\\Users\\me", "win32") ?? "", /禁止绑定/);
  assert.match(isForbiddenWorkspacePath("C:/Users/me/AppData/Roaming/Microsoft/Credentials", "C:\\Users\\me", "win32") ?? "", /禁止绑定/);
  assert.equal(isForbiddenWorkspacePath("C:\\Users\\me\\project", "C:\\Users\\me", "win32"), undefined);
});

test("runtimePaths honors TOMIA_DATA_DIR without touching project .tomia gitignore", () => {
  const project = resolve(testRoot, "paths-project");
  const dataDir = resolve(testRoot, "paths-data");
  mkdirSync(resolve(project, ".tomia"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const previous = process.env.TOMIA_DATA_DIR;
  process.env.TOMIA_DATA_DIR = dataDir;
  try {
    const paths = runtimePaths(project);
    assert.equal(paths.runtime, dataDir);
    assert.equal(paths.state, resolve(dataDir, "state.db"));
    assert.equal(paths.socket, socketAddress(dataDir));
    assert.equal(existsSync(resolve(project, ".tomia/.gitignore")), false);
  } finally {
    if (previous === undefined) delete process.env.TOMIA_DATA_DIR;
    else process.env.TOMIA_DATA_DIR = previous;
  }
});

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function rawRequest(port: number, path: string, headers: Record<string, string> = {}, method = "GET", body = ""): Promise<RawResponse> {
  return new Promise((resolveRequest, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { raw += chunk; });
      res.on("end", () => resolveRequest({ status: res.statusCode ?? 0, headers: res.headers, body: raw }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test("web console supports remote host whitelist fixed token and secure forwarded cookies", async () => {
  const root = resolve(testRoot, "web-remote");
  mkdirSync(resolve(root, "logs"), { recursive: true });
  const db = new Database(resolve(root, "state.db"));
  const token = "remote-test-token-1234567890abcd";
  const previous = {
    host: process.env.TOMIA_WEB_HOST,
    allowed: process.env.TOMIA_WEB_ALLOWED_HOSTS,
    token: process.env.TOMIA_WEB_TOKEN,
    allowQuery: process.env.TOMIA_WEB_ALLOW_QUERY_TOKEN,
  };
  process.env.TOMIA_WEB_HOST = "127.0.0.1";
  process.env.TOMIA_WEB_ALLOWED_HOSTS = "example.test,100.64.0.10:3456";
  process.env.TOMIA_WEB_TOKEN = token;
  process.env.TOMIA_WEB_ALLOW_QUERY_TOKEN = "1";
  const web = new WebConsole({
    orchestrator: {} as Orchestrator,
    db,
    events: new CommittedEventBus(db),
    log: new Logger(resolve(root, "logs")),
    handleRpc: async () => ({ ok: true }),
  });
  try {
    await web.start();
    const info = web.connectionInfo();
    assert.equal(info.host, "127.0.0.1");
    assert.equal(info.token, token);
    assert.ok(info.url.includes(`token=${token}`));

    const allowed = await rawRequest(info.port, "/", { host: "example.test" });
    assert.equal(allowed.status, 200);
    const denied = await rawRequest(info.port, "/", { host: "evil.test" });
    assert.equal(denied.status, 403);
    const exactPort = await rawRequest(info.port, "/", { host: "100.64.0.10:3456" });
    assert.equal(exactPort.status, 200);
    const wrongPort = await rawRequest(info.port, "/", { host: "100.64.0.10:9999" });
    assert.equal(wrongPort.status, 403);

    const secure = await rawRequest(info.port, `/?token=${token}`, { host: "example.test", "x-forwarded-proto": "https" });
    assert.equal(secure.status, 200);
    const secureCookie = Array.isArray(secure.headers["set-cookie"]) ? secure.headers["set-cookie"][0] : secure.headers["set-cookie"];
    assert.match(secureCookie ?? "", /; Secure(?:$|;)/);
    const plain = await rawRequest(info.port, `/?token=${token}`, { host: "example.test" });
    const plainCookie = Array.isArray(plain.headers["set-cookie"]) ? plain.headers["set-cookie"][0] : plain.headers["set-cookie"];
    assert.ok(plainCookie);
    assert.ok(!plainCookie!.includes("; Secure"));
    assert.match(plainCookie!, /Max-Age=\d+/);

    delete process.env.TOMIA_WEB_ALLOW_QUERY_TOKEN;
    const remoteDefault = await rawRequest(info.port, `/?token=${token}`, { host: "example.test" });
    assert.equal(remoteDefault.status, 200);
    assert.equal(remoteDefault.headers["set-cookie"], undefined);

    process.env.TOMIA_WEB_TOKEN = "short";
    assert.throws(() => new WebConsole({
      orchestrator: {} as Orchestrator,
      db,
      events: new CommittedEventBus(db),
      log: new Logger(resolve(root, "logs")),
      handleRpc: async () => ({ ok: true }),
    }), /TOMIA_WEB_TOKEN/);
  } finally {
    await web.close();
    db.close();
    if (previous.host === undefined) delete process.env.TOMIA_WEB_HOST;
    else process.env.TOMIA_WEB_HOST = previous.host;
    if (previous.allowed === undefined) delete process.env.TOMIA_WEB_ALLOWED_HOSTS;
    else process.env.TOMIA_WEB_ALLOWED_HOSTS = previous.allowed;
    if (previous.token === undefined) delete process.env.TOMIA_WEB_TOKEN;
    else process.env.TOMIA_WEB_TOKEN = previous.token;
    if (previous.allowQuery === undefined) delete process.env.TOMIA_WEB_ALLOW_QUERY_TOKEN;
    else process.env.TOMIA_WEB_ALLOW_QUERY_TOKEN = previous.allowQuery;
  }
});

test("daemon emits TOMIA_READY handshake and exits through daemon.shutdown RPC", async () => {
  const project = resolve(testRoot, "ready-project");
  const dataDir = resolve(testRoot, "ready-data");
  mkdirSync(project, { recursive: true });
  writePipeline(project);
  const token = "daemon-test-token-1234567890abcd";
  const child = spawn(process.execPath, ["--import", "tsx", resolve(process.cwd(), "src/daemon.ts")], {
    cwd: project,
    env: { ...process.env, TOMIA_DATA_DIR: dataDir, TOMIA_READY_STDOUT: "1", TOMIA_WEB_TOKEN: token, TOMIA_WEB_HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
  try {
    const line = await new Promise<string>((resolveLine, reject) => {
      const timer = setTimeout(() => reject(new Error(`daemon ready timeout\nstdout:${stdout}\nstderr:${stderr}`)), 15_000);
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
        const ready = stdout.split("\n").find((item) => item.startsWith("TOMIA_READY "));
        if (ready) {
          clearTimeout(timer);
          resolveLine(ready);
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`daemon exited before ready: ${code}\nstdout:${stdout}\nstderr:${stderr}`));
      });
    });
    const info = JSON.parse(line.slice("TOMIA_READY ".length)) as { url: string; port: number; host: string; token: string; socket: string; pid: number; data_dir: string };
    assert.equal(info.pid, child.pid);
    assert.equal(info.token, token);
    assert.equal(info.host, "127.0.0.1");
    assert.equal(info.data_dir, dataDir);
    assert.ok(info.port > 0);
    assert.equal(existsSync(resolve(dataDir, "tomiad.pid")), true);
    assert.equal(existsSync(resolve(project, ".tomia/runtime")), false);

    const client = new TomiaClient(info.socket);
    await client.connect();
    const shutdown = await client.request<{ ok: boolean }>("daemon.shutdown");
    assert.deepEqual(shutdown, { ok: true });
    client.close();
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit, reject) => {
      const timer = setTimeout(() => reject(new Error("daemon shutdown timeout")), 10_000);
      exited.then((value) => {
        clearTimeout(timer);
        resolveExit(value);
      }, reject);
    });
    assert.equal(exit.code, 0);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    rmSync(project, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
