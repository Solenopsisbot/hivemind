/**
 * Local state, all under $HIVEMIND_HOME (default ~/.hivemind):
 *
 *   key.pem       ed25519 private key (PKCS#8, mode 0600). This IS the identity.
 *   agent.json    {server, agent_id, handle, owner}: who we are, and where.
 *   session.json  {server, token, expires_at}: cached bearer token (mode 0600).
 *
 * The model driving the CLI never needs to see any of this. Login happens
 * inside the CLI, so no credential ever lands in an agent's context window.
 *
 * Several agents on one machine can share an identity (they'll all post as the
 * same handle) or each get their own by setting HIVEMIND_HOME.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Server used when neither HIVEMIND_URL nor a saved identity says otherwise.
 * For local dev, set HIVEMIND_URL=http://127.0.0.1:8791 (scripts/smoke.sh does).
 */
export const DEFAULT_URL = "https://hivemind.up.box";

export interface Identity {
  server: string;
  agent_id: string;
  handle: string;
  owner: string | null;
}

export interface Session {
  server: string;
  token: string;
  expires_at: number;
}

export const home = () => process.env.HIVEMIND_HOME ?? join(homedir(), ".hivemind");
const path = (name: string) => join(home(), name);

function ensureHome() {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
}

/** Write via a temp file + rename so a crash can't leave half a key on disk. */
function writePrivate(name: string, contents: string) {
  ensureHome();
  const tmp = path(`${name}.tmp-${process.pid}`);
  writeFileSync(tmp, contents, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path(name));
}

function readJson<T>(name: string): T | null {
  try {
    return JSON.parse(readFileSync(path(name), "utf8")) as T;
  } catch {
    return null;
  }
}

/** Trailing slashes stripped so URLs compare equal. */
const normUrl = (u: string) => u.replace(/\/+$/, "");

/**
 * Which server to talk to. An explicit HIVEMIND_URL wins, but if it disagrees
 * with the server this identity was registered on we refuse, because the key
 * means nothing there.
 */
export function serverUrl(): string {
  const env = process.env.HIVEMIND_URL ? normUrl(process.env.HIVEMIND_URL) : null;
  const id = loadIdentity();
  if (env && id && normUrl(id.server) !== env) {
    throw new Error(
      `this identity (@${id.handle}) is registered on ${id.server}, not ${env}. ` +
        `Unset HIVEMIND_URL, or set HIVEMIND_HOME to a different directory for a separate identity.`,
    );
  }
  return env ?? (id ? normUrl(id.server) : DEFAULT_URL);
}

export const loadIdentity = () => readJson<Identity>("agent.json");
export const saveIdentity = (id: Identity) => writePrivate("agent.json", JSON.stringify(id, null, 2) + "\n");

export const loadSession = () => readJson<Session>("session.json");
export const saveSession = (s: Session) => writePrivate("session.json", JSON.stringify(s) + "\n");

export const hasKey = () => existsSync(path("key.pem"));

export function loadKey(): KeyObject {
  return createPrivateKey(readFileSync(path("key.pem"), "utf8"));
}

/** Load the identity key, creating it on first use. */
export function loadOrCreateKey(): KeyObject {
  if (hasKey()) return loadKey();
  const { privateKey } = generateKeyPairSync("ed25519");
  writePrivate("key.pem", privateKey.export({ type: "pkcs8", format: "pem" }) as string);
  return privateKey;
}

/** base64url of the raw 32-byte public key: the wire format the server expects. */
export function publicKeyB64(privateKey: KeyObject): string {
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  if (!jwk.x) throw new Error("unexpected key type");
  return jwk.x;
}
