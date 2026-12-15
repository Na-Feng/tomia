import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TOMIA_REPO = "Na-Feng/tomia";
export const TOMIA_REPO_URL = `https://github.com/${TOMIA_REPO}`;
export const TOMIA_RELEASES_URL = `${TOMIA_REPO_URL}/releases`;
export const TOMIA_RELEASES_API_URL = `https://api.github.com/repos/${TOMIA_REPO}/releases/latest`;

function readPackageVersion(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [resolve(here, "..", "package.json"), resolve(here, "..", "..", "package.json")]) {
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { name?: unknown; version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) return parsed.version.trim();
    } catch {
      continue;
    }
  }
  return "0.0.1";
}

export const TOMIA_VERSION = readPackageVersion();
