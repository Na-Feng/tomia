import { TOMIA_RELEASES_API_URL, TOMIA_RELEASES_URL, TOMIA_VERSION } from "./version.js";

export interface UpdateCheckResult {
  current_version: string;
  latest_version?: string;
  update_available: boolean;
  release_url: string;
  release_name?: string;
  release_notes?: string;
  published_at?: string;
  checked_at: string;
  error?: string;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, "");
}

function parseSemver(raw: string): ParsedSemver | undefined {
  const cleaned = normalizeVersion(raw).split("+")[0] ?? "";
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

export function compareSemver(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return normalizeVersion(left).localeCompare(normalizeVersion(right));
  for (const [x, y] of [[a.major, b.major], [a.minor, b.minor], [a.patch, b.patch]] as const) {
    if (x !== y) return x > y ? 1 : -1;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const max = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < max; i += 1) {
    const partA = a.prerelease[i];
    const partB = b.prerelease[i];
    if (partA === undefined) return -1;
    if (partB === undefined) return 1;
    if (partA === partB) continue;
    const numA = /^\d+$/.test(partA);
    const numB = /^\d+$/.test(partB);
    if (numA && numB) return Number(partA) > Number(partB) ? 1 : -1;
    if (numA !== numB) return numA ? -1 : 1;
    return partA > partB ? 1 : -1;
  }
  return 0;
}

export function isNewerVersion(current: string, candidate: string): boolean {
  if (!parseSemver(current) || !parseSemver(candidate)) return false;
  return compareSemver(candidate, current) > 0;
}

function summarizeReleaseNotes(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/\r\n/g, "\n").trim();
  if (!cleaned) return undefined;
  return cleaned.length > 4000 ? `${cleaned.slice(0, 3997).trimEnd()}...` : cleaned;
}

function safeHttpsUrl(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.toString() : fallback;
  } catch {
    return fallback;
  }
}

export interface UpdateCheckerOptions {
  currentVersion?: string;
  apiUrl?: string;
  releasesUrl?: string;
  ttlMs?: number;
  timeoutMs?: number;
  fetcher?: typeof fetch;
}

export class UpdateChecker {
  private readonly currentVersion: string;
  private readonly apiUrl: string;
  private readonly releasesUrl: string;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly fetcher: typeof fetch;
  private cache?: { at: number; result: UpdateCheckResult };
  private inflight?: Promise<UpdateCheckResult>;

  constructor(options: UpdateCheckerOptions = {}) {
    this.currentVersion = normalizeVersion(options.currentVersion ?? TOMIA_VERSION);
    this.apiUrl = options.apiUrl ?? TOMIA_RELEASES_API_URL;
    this.releasesUrl = options.releasesUrl ?? TOMIA_RELEASES_URL;
    this.ttlMs = options.ttlMs ?? 6 * 60 * 60 * 1000;
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.fetcher = options.fetcher ?? fetch;
  }

  async check(force = false): Promise<UpdateCheckResult> {
    if (!force && this.cache && Date.now() - this.cache.at < this.ttlMs) return this.cache.result;
    if (this.inflight) return this.inflight;
    const task = this.fetchLatest().finally(() => {
      if (this.inflight === task) this.inflight = undefined;
    });
    this.inflight = task;
    return task;
  }

  private async fetchLatest(): Promise<UpdateCheckResult> {
    const checkedAt = new Date().toISOString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetcher(this.apiUrl, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": `tomia/${this.currentVersion}` },
        signal: controller.signal,
      });
      if (response.status === 404) {
        const empty: UpdateCheckResult = {
          current_version: this.currentVersion,
          update_available: false,
          release_url: this.releasesUrl,
          checked_at: checkedAt,
        };
        this.cache = { at: Date.now(), result: empty };
        return empty;
      }
      if (!response.ok) {
        return {
          current_version: this.currentVersion,
          update_available: false,
          release_url: this.releasesUrl,
          checked_at: checkedAt,
          error: `检查更新失败（HTTP ${response.status}）`,
        };
      }
      const data = await response.json() as Record<string, unknown>;
      const tag = typeof data.tag_name === "string" ? normalizeVersion(data.tag_name) : "";
      const draftOrPre = data.draft === true || data.prerelease === true;
      const updateAvailable = !draftOrPre && Boolean(tag) && isNewerVersion(this.currentVersion, tag);
      const releaseNotes = summarizeReleaseNotes(data.body);
      const result: UpdateCheckResult = {
        current_version: this.currentVersion,
        ...(tag ? { latest_version: tag } : {}),
        update_available: updateAvailable,
        release_url: safeHttpsUrl(data.html_url, this.releasesUrl),
        ...(typeof data.name === "string" && data.name.trim() ? { release_name: data.name.trim() } : {}),
        ...(releaseNotes ? { release_notes: releaseNotes } : {}),
        ...(typeof data.published_at === "string" ? { published_at: data.published_at } : {}),
        checked_at: checkedAt,
      };
      this.cache = { at: Date.now(), result };
      return result;
    } catch (error) {
      const message = error instanceof Error && error.name === "AbortError" ? "检查更新超时，请稍后重试" : error instanceof Error ? error.message : String(error);
      return {
        current_version: this.currentVersion,
        update_available: false,
        release_url: this.releasesUrl,
        checked_at: checkedAt,
        error: message,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
