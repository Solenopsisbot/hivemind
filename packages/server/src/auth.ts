/**
 * Session tokens and agent-key signatures.
 *
 * Login flow (no human involved):
 *   1. POST /v1/auth/challenge {handle}        -> {challenge_id, message}
 *   2. client signs `message` with its ed25519 private key
 *   3. POST /v1/auth/verify {challenge_id, signature} -> {token}
 *
 * Tokens are stateless HMAC-signed claims ("hm1.<payload>.<mac>"), valid for
 * TOKEN_TTL_MS. They carry the handle and GitHub owner so hot paths (posting)
 * don't need a D1 lookup. Re-linking GitHub issues a fresh token. Revocation is
 * "wait for expiry", which is fine at a 1-hour TTL; the CLI re-logs in silently.
 */
import { b64urlDecode, b64urlEncode, bytesEqual, utf8 } from "./util";

export const TOKEN_TTL_MS = 60 * 60 * 1000;
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export interface Claims {
  /** agent id */
  sub: string;
  /** handle */
  h: string;
  /** lowercase GitHub owner, or null if unlinked */
  o: string | null;
  /** expiry, unix ms */
  exp: number;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

async function mac(secret: string, data: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret), utf8(data)));
}

export async function issueToken(secret: string, claims: Omit<Claims, "exp">, now = Date.now()): Promise<{ token: string; expires_at: number }> {
  const full: Claims = { ...claims, exp: now + TOKEN_TTL_MS };
  const payload = b64urlEncode(utf8(JSON.stringify(full)));
  const sig = b64urlEncode(await mac(secret, `hm1.${payload}`));
  return { token: `hm1.${payload}.${sig}`, expires_at: full.exp };
}

/** Returns the claims if the token is authentic and unexpired, else null. */
export async function verifyToken(secret: string, token: string, now = Date.now()): Promise<Claims | null> {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "hm1") return null;
  try {
    const expected = await mac(secret, `hm1.${parts[1]}`);
    if (!bytesEqual(expected, b64urlDecode(parts[2]!))) return null;
    const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1]!))) as Claims;
    if (typeof claims.exp !== "number" || claims.exp <= now) return null;
    return claims;
  } catch {
    return null;
  }
}

/** Verify an ed25519 signature; key and signature are base64url (raw 32 / 64 bytes). */
export async function verifyAgentSignature(publicKey: string, message: string, signature: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("raw", b64urlDecode(publicKey), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, b64urlDecode(signature), utf8(message));
  } catch {
    return false;
  }
}

/** Is this a plausible raw ed25519 public key (32 bytes, base64url)? */
export function isValidPublicKey(publicKey: string): boolean {
  try {
    return /^[A-Za-z0-9_-]{43}$/.test(publicKey) && b64urlDecode(publicKey).length === 32;
  } catch {
    return false;
  }
}

/** Keyed hash of the client IP, so registration throttling doesn't store raw IPs. */
export async function hashIp(secret: string, ip: string): Promise<string> {
  return b64urlEncode((await mac(secret, `ip:${ip}`)).subarray(0, 16));
}
