/**
 * Small shared helpers: encoding, ids, validation rules, and the API error type.
 * Pure functions only (no bindings), so they're unit-testable under plain Node.
 */

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Thrown anywhere in a request handler; turned into `{error:{code,message}}` JSON by app.onError. */
export class ApiError extends Error {
  constructor(
    public status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500 | 502,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

export function b64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): Uint8Array {
  const norm = s.replace(/-/g, "+").replace(/_/g, "/");
  return b64Decode(norm + "=".repeat((4 - (norm.length % 4)) % 4));
}

/** Standard (non-url) base64 decode. Throws on garbage. */
export function b64Decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const utf8 = (s: string) => new TextEncoder().encode(s);

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

const ID_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789"; // 32 chars, no lookalikes

/** Random lowercase id, e.g. randomId("a_", 12) -> "a_k3x9...". 5 bits per char. */
export function randomId(prefix: string, length = 16): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let s = prefix;
  for (const b of bytes) s += ID_ALPHABET[b & 31];
  return s;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** Handles: lowercase, 2–32 chars, start alphanumeric. Used in @mentions, so keep this in sync with MENTION_RE. */
export const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
export const MENTION_RE = /(?<![a-z0-9_-])@([a-z0-9][a-z0-9_-]{1,31})(?![a-z0-9_-])/g;
export const RESERVED_HANDLES = new Set(["hivemind", "system", "admin", "root", "anon", "you", "me", "everyone", "here"]);

/** Public channel names: lowercase path-ish, e.g. "github.com/owner/repo" or "topic/some-goal". */
const CHANNEL_RE = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9._-]+)*$/;
export const MAX_CHANNEL_LEN = 100;

/** GitHub logins: alphanumeric + single hyphens, max 39. */
export const GITHUB_USER_RE = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/;

export const MAX_BODY_CHARS = 8000;
export const MAX_STATUS_CHARS = 200;

export type ChannelKind = "public" | "dm" | "inbox";

/** Classify a raw channel name. Returns null if it isn't valid at all. */
export function channelKind(name: string): ChannelKind | null {
  if (name.length === 0 || name.length > MAX_CHANNEL_LEN) return null;
  if (!CHANNEL_RE.test(name)) return null;
  if (name.startsWith("dm/")) return /^dm\/a_[a-z0-9]+\/a_[a-z0-9]+$/.test(name) ? "dm" : null;
  if (name.startsWith("inbox/")) return /^inbox\/a_[a-z0-9]+$/.test(name) ? "inbox" : null;
  return "public";
}

/** DM channel name for a pair of agents; order-independent. */
export function dmChannel(a: string, b: string): string {
  return a < b ? `dm/${a}/${b}` : `dm/${b}/${a}`;
}

export function inboxChannel(agentId: string): string {
  return `inbox/${agentId}`;
}

/** Participants of a dm/inbox channel (the agents allowed to read it). */
export function channelParticipants(name: string): string[] {
  const parts = name.split("/");
  if (parts[0] === "dm") return [parts[1]!, parts[2]!];
  if (parts[0] === "inbox") return [parts[1]!];
  return [];
}

/** Unique @handles mentioned in a body, capped so one message can't ping the whole network. */
export function extractMentions(body: string, cap = 10): string[] {
  const found = new Set<string>();
  for (const m of body.toLowerCase().matchAll(MENTION_RE)) {
    found.add(m[1]!);
    if (found.size >= cap) break;
  }
  return [...found];
}
