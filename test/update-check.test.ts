import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TOMIA_RELEASES_URL, TOMIA_REPO, TOMIA_VERSION } from "../src/version.js";
import { compareSemver, isNewerVersion, normalizeVersion } from "../src/update-check.js";
import { visibleUpdateInfo } from "../src/ui/update.js";

test("version module matches package.json and repository metadata", () => {
  const pkg = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8")) as { version: string };
  const desktopPkg = JSON.parse(readFileSync(resolve(process.cwd(), "desktop/package.json"), "utf8")) as { version: string };
  assert.equal(TOMIA_VERSION, pkg.version);
  assert.equal(desktopPkg.version, pkg.version);
  assert.equal(TOMIA_REPO, "Na-Feng/tomia");
  assert.equal(TOMIA_RELEASES_URL, "https://github.com/Na-Feng/tomia/releases");
});

test("semver comparison handles v prefix, prerelease and invalid strings", () => {
  assert.equal(normalizeVersion("v1.2.3"), "1.2.3");
  assert.equal(compareSemver("0.2.0", "0.1.9"), 1);
  assert.equal(compareSemver("1.0.0", "1.0.0-beta.1"), 1);
  assert.equal(compareSemver("1.0.0-beta.2", "1.0.0-beta.1"), 1);
  assert.equal(isNewerVersion("0.1.0", "v0.1.1"), true);
  assert.equal(isNewerVersion("0.1.0", "v0.1.0"), false);
  assert.equal(isNewerVersion("0.2.0", "v0.1.9"), false);
  assert.equal(isNewerVersion("0.1.0", "not-a-version"), false);
});
test("visibleUpdateInfo respects dismissed version and availability flag", () => {
  const info = {
    current_version: "0.1.0",
    latest_version: "0.2.0",
    update_available: true,
    release_url: TOMIA_RELEASES_URL,
    checked_at: "2026-12-10T00:00:00Z",
  };
  assert.equal(visibleUpdateInfo({ checking: false, info, dismissedVersion: null })?.latest_version, "0.2.0");
  assert.equal(visibleUpdateInfo({ checking: false, info, dismissedVersion: "0.2.0" }), null);
  assert.equal(visibleUpdateInfo({ checking: false, info: { ...info, update_available: false }, dismissedVersion: null }), null);
});

test("CLI --version outputs unified Tomia version", () => {
  const output = execFileSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--version"], { encoding: "utf8" }).trim();
  assert.equal(output, `tomia ${TOMIA_VERSION}`);
});
