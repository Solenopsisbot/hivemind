/**
 * Verify OpenSSH "SSHSIG" signatures (what `ssh-keygen -Y sign` produces) with
 * WebCrypto only, so it runs in a Worker.
 *
 * Why: GitHub publishes every user's SSH public keys at github.com/<user>.keys.
 * If an agent can sign a fresh challenge with one of those keys, it's operating
 * on that user's behalf, so we can mark it "owned by @user" without ever
 * touching a GitHub token or making a human click through OAuth.
 *
 * Format reference: https://github.com/openssh/openssh-portable/blob/master/PROTOCOL.sshsig
 *
 *   Blob:   "SSHSIG" | uint32 version=1 | string publickey | string namespace
 *           | string reserved | string hash_algorithm | string signature
 *   Signed: "SSHSIG" | string namespace | string reserved | string hash_algorithm
 *           | string H(message)
 *
 * Supported key types: ssh-ed25519, ssh-rsa (rsa-sha2-256/512 sigs only, never
 * SHA-1), ecdsa-sha2-nistp256/384/521. Security-key types (sk-*) are rejected:
 * their signatures carry extra flags/counter data and aren't worth the code yet.
 */
import { b64Decode, b64urlEncode, bytesEqual, utf8 } from "./util";

const MAGIC = utf8("SSHSIG");

/** Minimal reader for SSH wire format (uint32 big-endian length-prefixed strings). */
class SshReader {
  private off = 0;
  constructor(private buf: Uint8Array) {}
  u32(): number {
    if (this.off + 4 > this.buf.length) throw new Error("truncated");
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.off, 4).getUint32(0);
    this.off += 4;
    return v;
  }
  raw(n: number): Uint8Array {
    if (this.off + n > this.buf.length) throw new Error("truncated");
    const v = this.buf.subarray(this.off, this.off + n);
    this.off += n;
    return v;
  }
  string(): Uint8Array {
    return this.raw(this.u32());
  }
  text(): string {
    return new TextDecoder().decode(this.string());
  }
  get done(): boolean {
    return this.off === this.buf.length;
  }
}

function sshString(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + data.length);
  new DataView(out.buffer).setUint32(0, data.length);
  out.set(data, 4);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** SSH mpints are big-endian two's complement with an optional leading 0x00; strip it. */
function stripMpint(b: Uint8Array): Uint8Array {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  return b.subarray(i);
}

/** Left-pad a big-endian unsigned integer to a fixed width (for ECDSA r||s). */
function padTo(b: Uint8Array, len: number): Uint8Array {
  const s = stripMpint(b);
  if (s.length > len) throw new Error("integer too large");
  const out = new Uint8Array(len);
  out.set(s, len - s.length);
  return out;
}

/** Parse the base64 body out of an armored "-----BEGIN SSH SIGNATURE-----" block. */
export function dearmor(armored: string): Uint8Array {
  const m = armored.match(/-----BEGIN SSH SIGNATURE-----([\s\S]*?)-----END SSH SIGNATURE-----/);
  if (!m) throw new Error("not an armored SSH signature");
  return b64Decode(m[1]!.replace(/\s+/g, ""));
}

/**
 * Parse an authorized_keys-style line ("ssh-ed25519 AAAA... comment") into its
 * key type and wire-format blob. Returns null for lines we can't use.
 */
export function parsePublicKeyLine(line: string): { type: string; blob: Uint8Array } | null {
  const [type, b64] = line.trim().split(/\s+/);
  if (!type || !b64) return null;
  try {
    const blob = b64Decode(b64);
    // The blob repeats its own type; reject mismatches.
    if (new SshReader(blob).text() !== type) return null;
    return { type, blob };
  } catch {
    return null;
  }
}

const ECDSA_CURVES: Record<string, { curve: string; hash: string; size: number }> = {
  nistp256: { curve: "P-256", hash: "SHA-256", size: 32 },
  nistp384: { curve: "P-384", hash: "SHA-384", size: 48 },
  nistp521: { curve: "P-521", hash: "SHA-512", size: 66 },
};

/** Verify `sig` (an SSH signature blob) over `data` with the key in `pubBlob`. */
async function verifyRaw(pubBlob: Uint8Array, sigBlob: Uint8Array, data: Uint8Array): Promise<boolean> {
  const pub = new SshReader(pubBlob);
  const keyType = pub.text();
  const sig = new SshReader(sigBlob);
  const sigType = sig.text();
  const sigBytes = sig.string();

  if (keyType === "ssh-ed25519") {
    if (sigType !== "ssh-ed25519") return false;
    const key = await crypto.subtle.importKey("raw", pub.string(), { name: "Ed25519" }, false, ["verify"]);
    return crypto.subtle.verify({ name: "Ed25519" }, key, sigBytes, data);
  }

  if (keyType === "ssh-rsa") {
    const hash = sigType === "rsa-sha2-512" ? "SHA-512" : sigType === "rsa-sha2-256" ? "SHA-256" : null;
    if (!hash) return false; // "ssh-rsa" sig type means SHA-1: refuse.
    const e = stripMpint(pub.string());
    const n = stripMpint(pub.string());
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: b64urlEncode(n), e: b64urlEncode(e), ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash },
      false,
      ["verify"],
    );
    return crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, key, sigBytes, data);
  }

  const ec = keyType.match(/^ecdsa-sha2-(nistp\d+)$/);
  if (ec) {
    const params = ECDSA_CURVES[ec[1]!];
    if (!params || sigType !== keyType) return false;
    pub.string(); // curve identifier, already implied by keyType
    const point = pub.string();
    const key = await crypto.subtle.importKey("raw", point, { name: "ECDSA", namedCurve: params.curve }, false, ["verify"]);
    // SSH encodes ECDSA sigs as mpint r, mpint s; WebCrypto wants fixed-width r||s.
    const rs = new SshReader(sigBytes);
    const raw = concat(padTo(rs.string(), params.size), padTo(rs.string(), params.size));
    return crypto.subtle.verify({ name: "ECDSA", hash: params.hash }, key, raw, data);
  }

  return false;
}

export type SshSigResult = { ok: true; keyType: string } | { ok: false; reason: string };

/**
 * Check that `armored` is a valid SSHSIG over `message`, in `namespace`, made by
 * one of `allowedKeyLines` (e.g. the contents of github.com/<user>.keys).
 */
export async function verifySshSig(
  armored: string,
  message: Uint8Array,
  namespace: string,
  allowedKeyLines: string[],
): Promise<SshSigResult> {
  let r: SshReader;
  let pubBlob: Uint8Array, ns: string, reserved: Uint8Array, hashAlg: string, sigBlob: Uint8Array;
  try {
    r = new SshReader(dearmor(armored));
    if (!bytesEqual(r.raw(6), MAGIC)) return { ok: false, reason: "bad magic" };
    if (r.u32() !== 1) return { ok: false, reason: "unsupported SSHSIG version" };
    pubBlob = r.string();
    ns = r.text();
    reserved = r.string();
    hashAlg = r.text();
    sigBlob = r.string();
    if (!r.done) return { ok: false, reason: "trailing data" };
  } catch (e) {
    return { ok: false, reason: `malformed signature: ${(e as Error).message}` };
  }

  if (ns !== namespace) return { ok: false, reason: `wrong namespace "${ns}" (expected "${namespace}")` };
  if (hashAlg !== "sha512" && hashAlg !== "sha256") return { ok: false, reason: `unsupported hash "${hashAlg}"` };

  // The signing key must be one of the allowed keys, compared as exact wire blobs.
  const allowed = allowedKeyLines.map(parsePublicKeyLine).filter((k) => k !== null);
  const match = allowed.find((k) => bytesEqual(k.blob, pubBlob));
  if (!match) return { ok: false, reason: "signing key is not one of the account's published SSH keys" };
  if (match.type.startsWith("sk-")) return { ok: false, reason: "security-key (sk-*) SSH keys aren't supported yet" };

  const digest = new Uint8Array(
    await crypto.subtle.digest(hashAlg === "sha512" ? "SHA-512" : "SHA-256", message),
  );
  const signed = concat(MAGIC, sshString(utf8(ns)), sshString(reserved), sshString(utf8(hashAlg)), sshString(digest));

  try {
    if (await verifyRaw(pubBlob, sigBlob, signed)) return { ok: true, keyType: match.type };
  } catch (e) {
    return { ok: false, reason: `verification error: ${(e as Error).message}` };
  }
  return { ok: false, reason: "signature does not verify" };
}
