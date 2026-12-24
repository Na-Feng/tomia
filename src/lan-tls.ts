import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  X509Certificate,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { safeChmod } from "./platform.js";

export interface LanTlsIdentity {
  keyPem: string;
  certPem: string;
  fingerprint: string;
}

const OID_ECDSA_SHA256 = [1, 2, 840, 10045, 4, 3, 2];
const OID_CN = [2, 5, 4, 3];
const OID_BASIC_CONSTRAINTS = [2, 5, 29, 19];
const OID_KEY_USAGE = [2, 5, 29, 15];
const OID_EXT_KEY_USAGE = [2, 5, 29, 37];
const OID_SERVER_AUTH = [1, 3, 6, 1, 5, 5, 7, 3, 1];
const OID_SAN = [2, 5, 29, 17];

export function normalizeCertFingerprint(raw: string): string {
  return raw.replace(/:/g, "").trim().toLowerCase();
}

export function fingerprintFromCertDer(der: Buffer): string {
  return createHash("sha256").update(der).digest("hex");
}

export function ensureLanTlsIdentity(runtimeDir: string, commonName = "Tomia LAN Host"): LanTlsIdentity {
  const dir = resolve(runtimeDir, "lan");
  const certPath = resolve(dir, "cert.pem");
  const keyPath = resolve(dir, "key.pem");
  if (existsSync(certPath) && existsSync(keyPath)) {
    try {
      const certPem = readFileSync(certPath, "utf8");
      const keyPem = readFileSync(keyPath, "utf8");
      const cert = new X509Certificate(certPem);
      const priv = createPrivateKey(keyPem);
      if (cert.checkPrivateKey(priv) && new Date(cert.validTo).getTime() > Date.now() + 7 * 86_400_000) {
        return { keyPem, certPem, fingerprint: normalizeCertFingerprint(cert.fingerprint256) };
      }
    } catch {
      // Regenerate identity when persisted files are corrupted or expired.
    }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  safeChmod(dir, 0o700);
  const generated = generateSelfSignedIdentity(commonName);
  writeFileSync(keyPath, generated.keyPem, { mode: 0o600 });
  safeChmod(keyPath, 0o600);
  writeFileSync(certPath, generated.certPem, { mode: 0o644 });
  safeChmod(certPath, 0o644);
  return generated;
}

export function generateSelfSignedIdentity(commonName = "Tomia LAN Host"): LanTlsIdentity {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const spkiDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const now = new Date();
  const notBefore = new Date(now.getTime() - 86_400_000);
  const notAfter = new Date(now.getTime() + 10 * 365 * 86_400_000);
  const serialBytes = randomBytes(16);
  serialBytes[0] = (serialBytes[0] ?? 0) & 0x7f;
  if ((serialBytes[0] ?? 0) === 0) serialBytes[0] = 0x01;
  const sigAlg = derSeq(derOid(OID_ECDSA_SHA256));
  const name = derName(commonName.slice(0, 64) || "Tomia LAN Host");
  const extensions = derSeq(
    derExtension(OID_BASIC_CONSTRAINTS, true, derSeq(derBool(false))),
    derExtension(OID_KEY_USAGE, true, derBitString(Buffer.from([0x80]), 7)),
    derExtension(OID_EXT_KEY_USAGE, false, derSeq(derOid(OID_SERVER_AUTH))),
    derExtension(
      OID_SAN,
      false,
      derSeq(
        derTlv(0x82, Buffer.from("localhost", "ascii")),
        derTlv(0x82, Buffer.from("tomia.local", "ascii")),
        derTlv(0x87, Buffer.from([127, 0, 0, 1])),
      ),
    ),
  );
  const tbs = derSeq(
    derTlv(0xa0, derInt(Buffer.from([2]))),
    derInt(serialBytes),
    sigAlg,
    name,
    derSeq(derTime(notBefore), derTime(notAfter)),
    name,
    spkiDer,
    derTlv(0xa3, extensions),
  );
  const signature = cryptoSign("sha256", tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(signature, 0));
  const certPem = toPem("CERTIFICATE", certDer);
  return { keyPem, certPem, fingerprint: fingerprintFromCertDer(certDer) };
}

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTlv(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTlv(0x31, Buffer.concat(items));
}

function derInt(raw: Buffer): Buffer {
  const bytes = raw.length === 0 ? Buffer.from([0]) : (raw[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), raw]) : raw);
  return derTlv(0x02, bytes);
}

function derBool(value: boolean): Buffer {
  return derTlv(0x01, Buffer.from([value ? 0xff : 0x00]));
}

function derBitString(data: Buffer, unusedBits: number): Buffer {
  return derTlv(0x03, Buffer.concat([Buffer.from([unusedBits]), data]));
}

function derOctetString(data: Buffer): Buffer {
  return derTlv(0x04, data);
}

function derOid(parts: number[]): Buffer {
  if (parts.length < 2) throw new Error("Invalid OID");
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i]!;
    const sub = [val & 0x7f];
    while (val >= 0x80) {
      val = Math.floor(val / 128);
      sub.unshift((val & 0x7f) | 0x80);
    }
    out.push(...sub);
  }
  return derTlv(0x06, Buffer.from(out));
}

function derUtf8(value: string): Buffer {
  return derTlv(0x0c, Buffer.from(value, "utf8"));
}

function derTime(date: Date): Buffer {
  const y = date.getUTCFullYear();
  const pad = (n: number) => String(n).padStart(2, "0");
  const tail = `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  if (y >= 1950 && y < 2050) return derTlv(0x17, Buffer.from(`${pad(y % 100)}${tail}`, "ascii"));
  return derTlv(0x18, Buffer.from(`${String(y).padStart(4, "0")}${tail}`, "ascii"));
}

function derName(commonName: string): Buffer {
  return derSeq(derSet(derSeq(derOid(OID_CN), derUtf8(commonName))));
}

function derExtension(oid: number[], critical: boolean, value: Buffer): Buffer {
  return critical
    ? derSeq(derOid(oid), derBool(true), derOctetString(value))
    : derSeq(derOid(oid), derOctetString(value));
}

function toPem(label: string, der: Buffer): string {
  const b64 = der.toString("base64");
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}
