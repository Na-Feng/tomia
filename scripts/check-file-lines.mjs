import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, relative, resolve } from "node:path";

const MAX_LINES = 1000;
const ROOTS = ["src", "desktop/src"];
const EXTS = new Set([".ts", ".tsx", ".cts", ".mts"]);
const LEGACY_LIMITS = new Map([
  ["desktop/src/main.ts", 1008],
]);

function walk(dir, out) {
  for (const entry of readdirSync(dir)) {
    const full = resolve(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, out);
    else if (EXTS.has(extname(entry))) out.push(full);
  }
}

const root = process.cwd();
const files = [];
for (const rel of ROOTS) walk(resolve(root, rel), files);

const violations = [];
for (const file of files) {
  const rel = relative(root, file).replace(/\\/g, "/");
  const lines = readFileSync(file, "utf8").split("\n").length - 1;
  const limit = LEGACY_LIMITS.get(rel) ?? MAX_LINES;
  if (lines > limit) violations.push({ rel, lines, limit });
}

if (violations.length > 0) {
  for (const v of violations) {
    console.error(`File line limit exceeded: ${v.rel} has ${v.lines} lines (limit: ${v.limit})`);
  }
  process.exit(1);
}
