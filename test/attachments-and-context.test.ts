import { after, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { Database } from "../src/db.js";
import { ArtifactStore } from "../src/artifacts.js";
import { storeUploadedAttachment, extractPdfText, formatAttachmentsForPrompt } from "../src/attachments.js";
import { listGitContextSources, materializeGitContext, validateSafeFetchUrl, htmlToReadableText, isPrivateIpAddress } from "../src/context-sources.js";
import { makeRepo, cleanup } from "./helpers.js";

const openDbs: Database[] = [];
after(async () => {
  for (const db of openDbs.splice(0)) db.close();
  await cleanup();
});

function makeArtifactStore(root: string, secrets: string[] = []): ArtifactStore {
  mkdirSync(resolve(root, "art"), { recursive: true });
  const db = new Database(resolve(root, "art.db"));
  openDbs.push(db);
  return new ArtifactStore(resolve(root, "art"), db, secrets);
}

function makeTextPdf(text: string): Buffer {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const compressed = deflateSync(Buffer.from(stream, "latin1"));
  const parts = [
    "%PDF-1.4\n",
    "1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n",
    "2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1>>\nendobj\n",
    "3 0 obj\n<</Type/Page/Parent 2 0 R/Contents 4 0 R>>\nendobj\n",
    `4 0 obj\n<</Length ${compressed.length}/Filter/FlateDecode>>\nstream\n`,
  ];
  return Buffer.concat([Buffer.from(parts.join(""), "latin1"), compressed, Buffer.from("\nendstream\nendobj\n%%EOF", "latin1")]);
}

test("storeUploadedAttachment handles text/redaction/limits/binary and PDF extraction", async () => {
  const root = await makeRepo("attachments");
  const artifacts = makeArtifactStore(root, ["sk-testsecret123"]);

  const text = storeUploadedAttachment(Buffer.from("line1\nsk-testsecret123\nline3\n"), { name: "notes.txt", artifacts });
  assert.equal(text.kind, "file");
  assert.equal(text.line_count, 4);
  assert.ok(text.preview.includes("line1"));
  assert.ok(!artifacts.get(text.uri).text.includes("sk-testsecret123"), "secret must be redacted in stored artifact");
  assert.ok(artifacts.get(text.uri).text.includes("[REDACTED]"));

  assert.throws(() => storeUploadedAttachment(Buffer.from(""), { name: "x.txt", artifacts }), /为空/);
  assert.throws(() => storeUploadedAttachment(Buffer.alloc(2 * 1024 * 1024 + 1, 97), { name: "big.txt", artifacts }), /上限/);
  assert.throws(() => storeUploadedAttachment(Buffer.from([0x41, 0x00, 0x42]), { name: "bin.txt", artifacts }), /二进制/);
  assert.throws(() => storeUploadedAttachment(Buffer.from([0x89, 0x50, 0x4e, 0x47]), { name: "img.png", artifacts }), /不支持/);

  const pdf = storeUploadedAttachment(makeTextPdf("Hello PDF World"), { name: "doc.pdf", artifacts });
  assert.equal(pdf.kind, "pdf");
  assert.ok(pdf.preview.includes("Hello PDF World"), `pdf preview missing extracted text: ${pdf.preview}`);
  assert.equal(pdf.note, undefined);

  const scanned = storeUploadedAttachment(Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF"), { name: "scan.pdf", artifacts });
  assert.equal(scanned.kind, "pdf");
  assert.ok(scanned.note?.includes("扫描件"), "scanned pdf should carry warning note");
  assert.ok(scanned.preview.includes("未提取到可读文本"));

  const magicPdf = storeUploadedAttachment(makeTextPdf("Magic Detected"), { name: "noext", artifacts });
  assert.equal(magicPdf.kind, "pdf");

  assert.equal(extractPdfText(Buffer.from("not a pdf at all")), "");
});

test("formatAttachmentsForPrompt caps content and references artifact uri", async () => {
  const root = await makeRepo("fmt-att");
  const artifacts = makeArtifactStore(root);
  const att = storeUploadedAttachment(Buffer.from("x".repeat(5000)), { name: "long.log", artifacts });
  const block = formatAttachmentsForPrompt([att], artifacts);
  assert.ok(block.includes("[Attached file: long.log"));
  assert.ok(block.includes(att.uri));
  assert.ok(block.includes("artifact_get"), "truncated attachment should reference artifact_get");
  assert.equal(formatAttachmentsForPrompt([], artifacts), "");
  assert.equal(formatAttachmentsForPrompt(undefined, artifacts), "");
});

test("git context sources and materialization incl. injection rejection", async () => {
  const root = await makeRepo("gitctx");
  writeFileSync(resolve(root, "tracked.txt"), "base\n");
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-m", "base commit"], { cwd: root, env: { ...process.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "user.email", GIT_CONFIG_VALUE_0: "t@t", GIT_CONFIG_KEY_1: "user.name", GIT_CONFIG_VALUE_1: "t" } });

  const artifacts = makeArtifactStore(root);
  const sources = await listGitContextSources(root);
  assert.ok(sources.some((s) => s.kind === "unstaged"));
  assert.ok(sources.some((s) => s.kind === "staged"));
  assert.ok(sources.some((s) => s.kind === "commit" && s.label.includes("base commit")), `missing commit source: ${JSON.stringify(sources)}`);

  writeFileSync(resolve(root, "tracked.txt"), "base\nmodified\n");
  const unstaged = await materializeGitContext(root, { kind: "unstaged" }, artifacts);
  assert.equal(unstaged.kind, "git");
  assert.ok(unstaged.preview.includes("+modified"), `unstaged diff missing change: ${unstaged.preview}`);

  execFileSync("git", ["add", "tracked.txt"], { cwd: root });
  const staged = await materializeGitContext(root, { kind: "staged" }, artifacts);
  assert.ok(staged.preview.includes("+modified"));

  execFileSync("git", ["commit", "-m", "second"], { cwd: root, env: { ...process.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "user.email", GIT_CONFIG_VALUE_0: "t@t", GIT_CONFIG_KEY_1: "user.name", GIT_CONFIG_VALUE_1: "t" } });
  const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root }).toString().trim();
  const commit = await materializeGitContext(root, { kind: "commit", ref: head }, artifacts);
  assert.ok(commit.preview.includes("second") || commit.preview.includes("modified"));

  await assert.rejects(() => materializeGitContext(root, { kind: "commit", ref: "--option" }, artifacts), /Invalid commit ref/);
  await assert.rejects(() => materializeGitContext(root, { kind: "commit", ref: "; rm -rf" }, artifacts), /Invalid commit ref/);
  const nonGit = resolve(root, "..", `plain-nongit-${Date.now()}`);
  mkdirSync(nonGit, { recursive: true });
  assert.deepEqual(await listGitContextSources(nonGit), []);
  assert.deepEqual(await listGitContextSources(resolve(root, "missing-dir")), []);
});

test("validateSafeFetchUrl blocks private/loopback/credential targets", async () => {
  assert.equal(isPrivateIpAddress("127.0.0.1"), true);
  assert.equal(isPrivateIpAddress("10.1.2.3"), true);
  assert.equal(isPrivateIpAddress("169.254.169.254"), true);
  assert.equal(isPrivateIpAddress("192.168.1.1"), true);
  assert.equal(isPrivateIpAddress("172.16.0.1"), true);
  assert.equal(isPrivateIpAddress("100.64.0.1"), true);
  assert.equal(isPrivateIpAddress("::1"), true);
  assert.equal(isPrivateIpAddress("fe80::1"), true);
  assert.equal(isPrivateIpAddress("8.8.8.8"), false);
  assert.equal(isPrivateIpAddress("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateIpAddress("::ffff:7f00:1"), true);
  assert.equal(isPrivateIpAddress("::7f00:1"), true);
  assert.equal(isPrivateIpAddress("64:ff9b::a9fe:a9fe"), true);
  assert.equal(isPrivateIpAddress("2002:c0a8:101::"), true);
  assert.equal(isPrivateIpAddress("fd00::1"), true);
  assert.equal(isPrivateIpAddress("fe80::1%eth0"), true);
  assert.equal(isPrivateIpAddress("::ffff:808:808"), false);
  assert.equal(isPrivateIpAddress("64:ff9b::808:808"), false);
  assert.equal(isPrivateIpAddress("2606:4700:4700::1111"), false);
  assert.equal(isPrivateIpAddress("not-an-ip"), false);

  await assert.rejects(() => validateSafeFetchUrl("http://localhost/x"), /内网|本地/);
  await assert.rejects(() => validateSafeFetchUrl("http://127.0.0.1/"), /内网/);
  await assert.rejects(() => validateSafeFetchUrl("http://169.254.169.254/latest"), /内网/);
  await assert.rejects(() => validateSafeFetchUrl("http://[::1]/"), /内网/);
  await assert.rejects(() => validateSafeFetchUrl("http://[::ffff:7f00:1]/"), /内网/);
  await assert.rejects(() => validateSafeFetchUrl("http://[::ffff:a9fe:a9fe]/latest/meta-data/"), /内网/);
  await assert.rejects(() => validateSafeFetchUrl("http://[64:ff9b::7f00:1]/"), /内网/);
  await assert.rejects(() => validateSafeFetchUrl("http://[2002:7f00:1::]/"), /内网/);
  assert.equal((await validateSafeFetchUrl("http://[::ffff:808:808]/")).hostname, "[::ffff:808:808]");
  await assert.rejects(() => validateSafeFetchUrl("ftp://example.com/"), /http/);
  await assert.rejects(() => validateSafeFetchUrl("http://user:pass@example.com/"), /凭据/);
  await assert.rejects(() => validateSafeFetchUrl("http://host.internal/"), /内网|本地/);
  await assert.rejects(() => validateSafeFetchUrl("http://evil.example/", async () => ["10.0.0.5"]), /内网/);
  const ok = await validateSafeFetchUrl("https://example.com/page", async () => ["93.184.216.34"]);
  assert.equal(ok.hostname, "example.com");
});

test("htmlToReadableText strips scripts and extracts readable text", () => {
  const html = `<html><head><style>body{color:red}</style><script>evil()</script></head><body><h1>Title</h1><p>Hello &amp; welcome</p><ul><li>one</li><li>two</li></ul></body></html>`;
  const text = htmlToReadableText(html);
  assert.ok(text.includes("Title"));
  assert.ok(text.includes("Hello & welcome"));
  assert.ok(text.includes("- one"));
  assert.ok(!text.includes("evil()"), "script must be stripped");
});
