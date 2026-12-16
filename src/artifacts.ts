import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Database } from "./db.js";
import type { ArtifactRecord, ImageAttachment, ImageMimeType } from "./types.js";
import { redact } from "./policy.js";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface ArtifactSlice {
  text: string;
  total_lines: number;
  offset: number;
  limit: number;
}

export class ArtifactStore {
  constructor(private readonly root: string, private readonly db: Database, private readonly secrets: string[] = []) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
  }

  put(type: string, content: string, producer: string, options: { task_id?: string; round?: number; commit_sha?: string } = {}): ArtifactRecord {
    const safe = redact(content, this.secrets);
    const hash = createHash("sha256").update(safe).digest("hex");
    const path = resolve(this.root, hash.slice(0, 2), hash);
    mkdirSync(resolve(path, ".."), { recursive: true });
    if (!requireExists(path)) writeFileSync(path, safe, { mode: 0o600, flag: "wx" });
    const round = options.round ?? 0;
    const uri = `artifact://${type}/${options.task_id ?? producer}/${round}/${hash.slice(0, 12)}`;
    const record: ArtifactRecord = {
      uri, sha256: hash, type, size: Buffer.byteLength(safe), producer,
      created_at: new Date().toISOString(),
      ...(options.task_id === undefined ? {} : { task_id: options.task_id }),
      ...(options.round === undefined ? {} : { round: options.round }),
      ...(options.commit_sha === undefined ? {} : { commit_sha: options.commit_sha }),
    };
    this.db.addArtifact(record);
    return record;
  }

  putImage(bytes: Buffer, producer: string, name?: string): ImageAttachment {
    if (bytes.length === 0) throw new Error("Image is empty");
    if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`Image exceeds ${MAX_IMAGE_BYTES} bytes`);
    const mime = detectImageMime(bytes);
    if (!mime) throw new Error("Unsupported image format; allowed: PNG, JPEG, WEBP, GIF");
    const hash = createHash("sha256").update(bytes).digest("hex");
    const ext = mimeExtension(mime);
    const file = resolve(this.root, hash.slice(0, 2), `${hash}.${ext}`);
    mkdirSync(resolve(file, ".."), { recursive: true });
    if (!requireExists(file)) writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
    const uri = `artifact://image/${producer}/0/${hash.slice(0, 12)}.${ext}`;
    const record: ArtifactRecord = {
      uri, sha256: hash, type: mime, size: bytes.length, producer, created_at: new Date().toISOString(),
    };
    this.db.addArtifact(record);
    return { uri, sha256: hash, mime_type: mime, size: bytes.length, ...(name ? { name } : {}) };
  }

  pathFor(uri: string): string {
    const artifact = this.db.artifact(uri);
    if (!artifact) throw new Error(`Artifact not found: ${uri}`);
    const ext = artifact.type.startsWith("image/") ? `.${mimeExtension(artifact.type as ImageMimeType)}` : "";
    return resolve(this.root, artifact.sha256.slice(0, 2), `${artifact.sha256}${ext}`);
  }

  readBinary(uri: string): { bytes: Buffer; artifact: ArtifactRecord } {
    const artifact = this.db.artifact(uri);
    if (!artifact) throw new Error(`Artifact not found: ${uri}`);
    const path = this.pathFor(uri);
    return { bytes: readFileSync(path), artifact };
  }

  get(uri: string, options: { offset?: number; limit?: number; grep?: string } = {}): ArtifactSlice {
    const artifact = this.db.artifact(uri);
    if (!artifact) throw new Error(`Artifact not found: ${uri}`);
    const path = resolve(this.root, artifact.sha256.slice(0, 2), artifact.sha256);
    const text = readFileSync(path, "utf8");
    const allLines = text.split("\n");
    if (options.grep) {
      const matched = allLines.filter((line) => line.includes(options.grep ?? ""));
      return { text: matched.join("\n"), total_lines: allLines.length, offset: 0, limit: matched.length };
    }
    const offset = Math.max(0, options.offset ?? 0);
    const limit = Math.max(1, Math.min(options.limit ?? 200, 2000));
    return { text: allLines.slice(offset, offset + limit).join("\n"), total_lines: allLines.length, offset, limit };
  }

  summary(artifact: ArtifactRecord, max = 1000): string {
    const slice = this.get(artifact.uri, { limit: 12 });
    const preview = slice.text.slice(0, max);
    return `${artifact.uri}\n${artifact.type}, ${artifact.size} bytes, ${slice.total_lines} lines\n${preview}${slice.text.length >= max ? "…" : ""}`;
  }
}

function requireExists(path: string): boolean {
  try { readFileSync(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function detectImageMime(bytes: Buffer): ImageMimeType | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a")) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return undefined;
}

export function mimeExtension(mime: ImageMimeType): string {
  if (mime === "image/png") return "png";
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/webp") return "webp";
  return "gif";
}
