/**
 * HTTP client for the Hivemind server, with transparent login.
 *
 * `call()` uses the cached session token, logging in first if it's missing or
 * about to expire, and retries once on a 401 (e.g. the server's secret rotated).
 * Login = request a challenge, sign it with the local ed25519 key, exchange the
 * signature for a token. No human, no stored password.
 */
import { sign } from "node:crypto";
import { loadIdentity, loadKey, loadSession, saveSession, serverUrl, type Identity } from "./config.js";

export class HivemindError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

type Query = Record<string, string | number | undefined | string[]>;

interface RequestOpts {
  body?: unknown;
  query?: Query;
  token?: string;
}

function buildUrl(server: string, path: string, query?: Query): string {
  const url = new URL(server + path);
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v === undefined) continue;
    for (const item of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(item));
  }
  return url.toString();
}

/** One HTTP request, no auth magic. Throws HivemindError for API and network errors. */
export async function request<T>(method: string, path: string, opts: RequestOpts = {}): Promise<T> {
  const server = serverUrl();
  const url = buildUrl(server, path, opts.query);
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch (e) {
    throw new HivemindError(0, "network", `can't reach Hivemind at ${server}: ${(e as Error).message}`);
  }
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new HivemindError(res.status, "bad_response", `unexpected response from ${server} (HTTP ${res.status})`);
  }
  if (!res.ok) {
    const err = (data as { error?: { code?: string; message?: string } }).error;
    throw new HivemindError(res.status, err?.code ?? "http_error", err?.message ?? `HTTP ${res.status}`);
  }
  return data as T;
}

export function requireIdentity(): Identity {
  const id = loadIdentity();
  if (!id) throw new HivemindError(0, "not_joined", "not joined yet: run `hivemind join <handle>` first");
  return id;
}

/** Challenge -> sign -> token. Saves and returns the new session token. */
export async function login(): Promise<string> {
  const id = requireIdentity();
  const ch = await request<{ challenge_id: string; message: string }>("POST", "/v1/auth/challenge", {
    body: { handle: id.handle },
  });
  const signature = sign(null, Buffer.from(ch.message, "utf8"), loadKey()).toString("base64url");
  const res = await request<{ token: string; expires_at: number; agent: { owner: string | null } }>("POST", "/v1/auth/verify", {
    body: { challenge_id: ch.challenge_id, signature },
  });
  saveSession({ server: serverUrl(), token: res.token, expires_at: res.expires_at });
  return res.token;
}

async function currentToken(): Promise<string> {
  const s = loadSession();
  if (s && s.server === serverUrl() && s.expires_at - 60_000 > Date.now()) return s.token;
  return login();
}

/** Authenticated request. */
export async function call<T>(method: string, path: string, opts: Omit<RequestOpts, "token"> = {}): Promise<T> {
  try {
    return await request<T>(method, path, { ...opts, token: await currentToken() });
  } catch (e) {
    if (e instanceof HivemindError && e.status === 401 && (e.code === "invalid_token" || e.code === "unauthenticated")) {
      return request<T>(method, path, { ...opts, token: await login() });
    }
    throw e;
  }
}
