import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rootDir = resolve(desktopDir, "..");
const rootDist = resolve(rootDir, "dist");
const stageDir = resolve(desktopDir, ".server-stage");

function fail(message) {
  console.error(`prepare-server: ${message}`);
  process.exit(1);
}

if (!existsSync(resolve(rootDist, "daemon.js"))) {
  fail("missing dist/daemon.js; run npm run build:server first");
}
if (!existsSync(resolve(rootDist, "ui", "index.html"))) {
  fail("missing dist/ui/index.html; run npm run build first");
}

rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });
cpSync(rootDist, resolve(stageDir, "dist"), { recursive: true });

const rootPackage = JSON.parse(readFileSync(resolve(rootDir, "package.json"), "utf8"));
const stagePackage = {
  name: rootPackage.name,
  version: rootPackage.version,
  type: rootPackage.type,
  engines: rootPackage.engines,
  dependencies: rootPackage.dependencies,
};
writeFileSync(resolve(stageDir, "package.json"), `${JSON.stringify(stagePackage, null, 2)}\n`);
copyFileSync(resolve(rootDir, "package-lock.json"), resolve(stageDir, "package-lock.json"));

const npmCiArgs = ["ci", "--omit=dev", "--ignore-scripts"];
const npmExecPath = process.env.npm_execpath;
if (npmExecPath?.endsWith("npm-cli.js")) {
  execFileSync(process.execPath, [npmExecPath, ...npmCiArgs], { cwd: stageDir, stdio: "inherit" });
} else {
  execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", npmCiArgs, {
    cwd: stageDir,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
}
console.log(`prepare-server: staged production server at ${stageDir}`);
