import { writeFileSync, unlinkSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { TomiaDaemon } from "./daemon-runtime.js";

const daemon = new TomiaDaemon(process.cwd(), {
  desktopMode: process.env.TOMIA_DESKTOP_MODE === "1",
  onShutdownRequest: () => { void shutdown("rpc"); },
});
const pidFile = resolve(daemon.paths.runtime, "tomiad.pid");

await daemon.start();
writeFileSync(pidFile, String(process.pid), { mode: 0o600 });
if (process.env.TOMIA_READY_STDOUT === "1") process.stdout.write(`TOMIA_READY ${JSON.stringify(daemon.readyInfo())}\n`);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  daemon.log.info("daemon.signal", { signal });
  process.exitCode = signal === "uncaughtException" || signal === "unhandledRejection" ? 1 : 0;
  try {
    await daemon.stop();
  } catch (error) {
    daemon.log.error("daemon.stop.failed", { error: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  }
  if (existsSync(pidFile)) unlinkSync(pidFile);
  process.exit();
}

process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
process.on("SIGINT", () => { void shutdown("SIGINT"); });
process.on("uncaughtException", (error) => {
  daemon.log.error("daemon.uncaught", { error: error.message, stack: error.stack });
  void shutdown("uncaughtException");
});
process.on("unhandledRejection", (reason) => {
  daemon.log.error("daemon.unhandled_rejection", { error: reason instanceof Error ? reason.message : String(reason) });
  void shutdown("unhandledRejection");
});
