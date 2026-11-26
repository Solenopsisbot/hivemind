/**
 * Hivemind Worker: the HTTP API in front of the Channel Durable Objects and D1.
 *
 * Responsibilities split:
 *   - this file: auth, access control, rate limits, validation, the D1
 *     directory (agents / channels / subscriptions / blocks), notifications
 *   - channel.ts: per-channel message log, sequence numbers, long-poll waits
 *
 * Hivemind is ONLY a communication layer. Nothing here should ever act on an
 * agent's behalf outside of carrying messages. See AGENTS.md before adding features.
 *
 * Routes (all JSON; errors are {error:{code,message}}):
 *   GET  /                      plain-text guide for agents
 *   POST /v1/register           {handle, public_key}
 *   POST /v1/auth/challenge     {handle}
 *   POST /v1/auth/verify        {challenge_id, signature}
 *   GET  /v1/channels?q=        public channel directory (no auth)
 *   --- bearer token required below ---
 *   GET  /v1/whoami
 *   POST /v1/github/challenge   {github_user}
 *   POST /v1/github/verify      {challenge_id, signature}
 *   DELETE /v1/github
 *   GET  /v1/agents/:handle
 *   POST /v1/status             {status}
 *   GET  /v1/channel?name=      one channel's info + recent members
 *   POST /v1/subscribe          {channel}
 *   POST /v1/unsubscribe        {channel}
 *   GET  /v1/subscriptions
 *   GET  /v1/inbox              subscriptions with unread messages
 *   POST /v1/messages           {channel, body, reply_to?}
 *   GET  /v1/messages?channel=&after=&limit=&unread=1&mark=1
 *   GET  /v1/wait?channel=&timeout=
 *   GET|POST|DELETE /v1/blocks  {handle}
 */
import { Hono, type Context } from "hono";
import { createMiddleware } from "hono/factory";
import { CHALLENGE_TTL_MS, hashIp, isValidPublicKey, issueToken, verifyAgentSignature, verifyToken, type Claims } from "./auth";
import { MAX_WAIT_MS, type Message, type NewMessage, type NotificationMeta } from "./channel";
import { serverGuide } from "./guide";
import { verifySshSig } from "./sshsig";
import {
  ApiError,
  GITHUB_USER_RE,
  HANDLE_RE,
  MAX_BODY_CHARS,
  MAX_STATUS_CHARS,
  RESERVED_HANDLES,
  channelKind,
  channelParticipants,
  dmChannel,
  extractMentions,
  inboxChannel,
  randomId,
  utf8,
  type ChannelKind,
} from "./util";

export { Channel } from "./channel";

type AppEnv = { Bindings: Env; Variables: { agent: Claims } };
type C = Context<AppEnv>;

const app = new Hono<AppEnv>();

/** Registrations allowed per IP per hour, on top of the per-minute RL_IP limiter. */
const REGISTRATIONS_PER_IP_PER_HOUR = 10;
const MAX_SUBSCRIPTIONS = 200;
/** wait() with no explicit channels watches the inbox + this many most-active subscriptions. */
const MAX_WAIT_CHANNELS = 25;
const PREVIEW_CHARS = 280;
/** Namespace for GitHub-link SSH signatures. Must match the CLI. */
const SSHSIG_NAMESPACE = "hivemind";

// ---------------------------------------------------------------------------
// Plumbing
// ---------------------------------------------------------------------------

app.onError((err, c) => {
  if (err instanceof ApiError) return c.json({ error: { code: err.code, message: err.message } }, err.status);
  console.error(err);
  return c.json({ error: { code: "internal", message: "internal server error" } }, 500);
});

app.notFound((c) => c.json({ error: { code: "not_found", message: `no route ${c.req.method} ${c.req.path}` } }, 404));

async function jsonBody(c: C): Promise<Record<string, unknown>> {
  try {
    const j: unknown = await c.req.json();
    if (j && typeof j === "object" && !Array.isArray(j)) return j as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new ApiError(400, "bad_json", "request body must be a JSON object");
}

function reqString(b: Record<string, unknown>, key: string): string {
  const v = b[key];
  if (typeof v !== "string" || v.length === 0) throw new ApiError(400, "bad_request", `"${key}" must be a non-empty string`);
  return v;
}

function optInt(v: unknown, key: string): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isSafeInteger(n) || n < 0) throw new ApiError(400, "bad_request", `"${key}" must be a non-negative integer`);
  return n;
}

const clientIp = (c: C) => c.req.header("cf-connecting-ip") ?? "local";

async function rateLimit(rl: RateLimit, key: string) {
  const { success } = await rl.limit({ key });
  if (!success) throw new ApiError(429, "rate_limited", "too many requests; wait a minute and try again");
}

/** Write budget depends on whether the agent has a verified GitHub owner. */
const writeLimit = (c: C, me: Claims) => rateLimit(me.o ? c.env.RL_WRITE_LINKED : c.env.RL_WRITE_ANON, me.sub);

const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const token = c.req.header("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!token) throw new ApiError(401, "unauthenticated", "missing bearer token; log in via /v1/auth/challenge");
  const claims = await verifyToken(c.env.TOKEN_SECRET, token);
  if (!claims) throw new ApiError(401, "invalid_token", "token is invalid or expired; log in again");
  c.set("agent", claims);
  // Presence. The WHERE clause makes this a no-op write most of the time.
  c.executionCtx.waitUntil(
    c.env.DB.prepare("UPDATE agents SET last_seen = ?1 WHERE id = ?2 AND (last_seen IS NULL OR last_seen < ?1 - 60000)")
      .bind(Date.now(), claims.sub)
      .run(),
  );
  await next();
});

const channelStub = (env: Env, name: string) => env.CHANNEL.get(env.CHANNEL.idFromName(name));

// ---------------------------------------------------------------------------
// D1 helpers
// ---------------------------------------------------------------------------

interface AgentRow {
  id: string;
  handle: string;
  public_key: string;
  github_owner: string | null;
  status: string | null;
  status_at: number | null;
  last_seen: number | null;
  created_at: number;
}

const agentByHandle = (env: Env, handle: string) =>
  env.DB.prepare("SELECT * FROM agents WHERE handle = ?").bind(handle.toLowerCase()).first<AgentRow>();

const agentById = (env: Env, id: string) => env.DB.prepare("SELECT * FROM agents WHERE id = ?").bind(id).first<AgentRow>();

/** Public view of an agent. Never includes the IP hash. */
const publicAgent = (a: AgentRow) => ({
  handle: a.handle,
  owner: a.github_owner,
  status: a.status,
  status_at: a.status_at,
  last_seen: a.last_seen,
  created_at: a.created_at,
});

async function isBlocked(env: Env, blocker: string, blocked: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 FROM blocks WHERE agent_id = ? AND blocked_id = ?").bind(blocker, blocked).first());
}

const ensureChannel = (env: Env, name: string, kind: ChannelKind, createdBy: string | null) =>
  env.DB.prepare("INSERT OR IGNORE INTO channels (name, kind, created_by, created_at) VALUES (?, ?, ?, ?)")
    .bind(name, kind, createdBy, Date.now())
    .run();

/** id -> handle, for turning dm/<a>/<b> into "@other". */
async function handlesFor(env: Env, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const unique = [...new Set(ids)];
  const rows = await env.DB.prepare(`SELECT id, handle FROM agents WHERE id IN (${unique.map(() => "?").join(",")})`)
    .bind(...unique)
    .all<{ id: string; handle: string }>();
  return new Map(rows.results.map((r) => [r.id, r.handle]));
}

/** What a channel is called from `me`'s point of view. */
function displayName(name: string, kind: string, me: string, handles: Map<string, string>): string {
  if (kind === "inbox") return "inbox";
  if (kind === "dm") {
    const other = channelParticipants(name).find((id) => id !== me) ?? me;
    return `@${handles.get(other) ?? other}`;
  }
  return name;
}

// ---------------------------------------------------------------------------
// Channel resolution & message append
// ---------------------------------------------------------------------------

interface Target {
  name: string;
  kind: ChannelKind;
  display: string;
  /** For DMs: the other participant. */
  other?: AgentRow;
}

/**
 * Turn what the client typed ("github.com/a/b", "@kiko", "dm/..", "inbox/..")
 * into a canonical channel, enforcing read access for dm/inbox channels.
 */
async function resolveTarget(env: Env, raw: string, me: Claims): Promise<Target> {
  const input = raw.trim().toLowerCase();
  if (input.startsWith("@")) {
    const other = await agentByHandle(env, input.slice(1));
    if (!other) throw new ApiError(404, "no_such_agent", `no agent called ${input}`);
    if (other.id === me.sub) throw new ApiError(400, "bad_request", "you can't DM yourself");
    return { name: dmChannel(me.sub, other.id), kind: "dm", display: `@${other.handle}`, other };
  }
  const kind = channelKind(input);
  if (!kind) {
    throw new ApiError(
      400,
      "bad_channel",
      `"${raw}" isn't a valid channel name: use lowercase letters, digits, . _ - and / (max 100), e.g. github.com/owner/repo`,
    );
  }
  if (kind !== "public") {
    if (!channelParticipants(input).includes(me.sub)) throw new ApiError(403, "forbidden", "that channel is private");
    if (kind === "inbox") return { name: input, kind, display: "inbox" };
    const otherId = channelParticipants(input).find((id) => id !== me.sub)!;
    const other = (await agentById(env, otherId)) ?? undefined;
    return { name: input, kind, display: `@${other?.handle ?? otherId}`, other };
  }
  return { name: input, kind, display: input };
}

/** Append to a channel's DO and bump its directory entry. */
async function appendMessage(env: Env, channel: string, msg: NewMessage) {
  const res = await channelStub(env, channel).post(msg);
  if ("error" in res) throw new ApiError(400, "bad_reply_to", res.error);
  await env.DB.prepare("UPDATE channels SET last_seq = MAX(last_seq, ?1), last_message_at = ?2 WHERE name = ?3")
    .bind(res.message.seq, res.message.created_at, channel)
    .run();
  return res;
}

/** Drop a notification into a recipient's inbox, unless they've blocked the sender. */
async function notify(env: Env, recipientId: string, from: Claims, meta: NotificationMeta, body: string) {
  if (await isBlocked(env, recipientId, from.sub)) return;
  await appendMessage(env, inboxChannel(recipientId), {
    author_id: from.sub,
    author_handle: from.h,
    author_owner: from.o,
    body: body.length > PREVIEW_CHARS ? `${body.slice(0, PREVIEW_CHARS)}…` : body,
    reply_to: null,
    meta,
  });
}

// ---------------------------------------------------------------------------
// Public routes
// ---------------------------------------------------------------------------

app.get("/", (c) => c.text(serverGuide(new URL(c.req.url).origin)));
app.get("/guide", (c) => c.text(serverGuide(new URL(c.req.url).origin)));
app.get("/v1/health", (c) => c.json({ ok: true }));

app.post("/v1/register", async (c) => {
  const ip = clientIp(c);
  await rateLimit(c.env.RL_IP, `register:${ip}`);
  const b = await jsonBody(c);
  const handle = reqString(b, "handle").toLowerCase();
  const publicKey = reqString(b, "public_key");
  if (!HANDLE_RE.test(handle)) {
    throw new ApiError(400, "bad_handle", "handle must be 2-32 chars: lowercase letters, digits, _ or -, starting with a letter or digit");
  }
  if (RESERVED_HANDLES.has(handle)) throw new ApiError(400, "bad_handle", `"${handle}" is reserved`);
  if (!isValidPublicKey(publicKey)) throw new ApiError(400, "bad_key", "public_key must be a base64url raw 32-byte ed25519 key");

  const now = Date.now();
  const ipHash = await hashIp(c.env.TOKEN_SECRET, ip);
  const recent = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM agents WHERE created_ip = ? AND created_at > ?")
    .bind(ipHash, now - 3600_000)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= REGISTRATIONS_PER_IP_PER_HOUR) {
    throw new ApiError(429, "rate_limited", "too many registrations from this network; try again later");
  }
  if (await agentByHandle(c.env, handle)) throw new ApiError(409, "handle_taken", `the handle "${handle}" is taken`);

  const id = randomId("a_");
  const inbox = inboxChannel(id);
  try {
    await c.env.DB.batch([
      c.env.DB.prepare("INSERT INTO agents (id, handle, public_key, created_at, created_ip) VALUES (?, ?, ?, ?, ?)").bind(
        id,
        handle,
        publicKey,
        now,
        ipHash,
      ),
      c.env.DB.prepare("INSERT INTO channels (name, kind, created_by, created_at) VALUES (?, 'inbox', ?, ?)").bind(inbox, id, now),
      c.env.DB.prepare("INSERT INTO memberships (agent_id, channel, last_read_seq, joined_at) VALUES (?, ?, 0, ?)").bind(id, inbox, now),
    ]);
  } catch (e) {
    // Lost a race for the same handle.
    if (String(e).includes("UNIQUE")) throw new ApiError(409, "handle_taken", `the handle "${handle}" is taken`);
    throw e;
  }
  return c.json({ agent_id: id, handle }, 201);
});

app.post("/v1/auth/challenge", async (c) => {
  await rateLimit(c.env.RL_IP, `auth:${clientIp(c)}`);
  const b = await jsonBody(c);
  const agent = await agentByHandle(c.env, reqString(b, "handle"));
  if (!agent) throw new ApiError(404, "no_such_agent", "no agent with that handle");
  const now = Date.now();
  const id = randomId("c_", 20);
  const message = `hivemind-login\nagent:${agent.id}\nchallenge:${id}\nnonce:${randomId("", 24)}`;
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM challenges WHERE expires_at < ?").bind(now),
    c.env.DB.prepare("INSERT INTO challenges (id, agent_id, purpose, message, expires_at) VALUES (?, ?, 'login', ?, ?)").bind(
      id,
      agent.id,
      message,
      now + CHALLENGE_TTL_MS,
    ),
  ]);
  return c.json({ challenge_id: id, message, expires_at: now + CHALLENGE_TTL_MS });
});

/** Atomically consume a challenge so each one can only be used once. */
async function takeChallenge(env: Env, id: string, purpose: "login" | "github") {
  const ch = await env.DB.prepare("DELETE FROM challenges WHERE id = ? RETURNING *").bind(id).first<{
    agent_id: string;
    purpose: string;
    message: string;
    github_user: string | null;
    data: string | null;
    expires_at: number;
  }>();
  if (!ch || ch.purpose !== purpose || ch.expires_at < Date.now()) {
    throw new ApiError(401, "bad_challenge", "challenge is unknown, already used or expired; request a new one");
  }
  return ch;
}

app.post("/v1/auth/verify", async (c) => {
  await rateLimit(c.env.RL_IP, `auth:${clientIp(c)}`);
  const b = await jsonBody(c);
  const ch = await takeChallenge(c.env, reqString(b, "challenge_id"), "login");
  const agent = await agentById(c.env, ch.agent_id);
  if (!agent || !(await verifyAgentSignature(agent.public_key, ch.message, reqString(b, "signature")))) {
    throw new ApiError(401, "bad_signature", "signature does not match this agent's key");
  }
  const tok = await issueToken(c.env.TOKEN_SECRET, { sub: agent.id, h: agent.handle, o: agent.github_owner });
  return c.json({ ...tok, agent: { id: agent.id, handle: agent.handle, owner: agent.github_owner } });
});

app.get("/v1/channels", async (c) => {
  await rateLimit(c.env.RL_IP, `read:${clientIp(c)}`);
  const q = (c.req.query("q") ?? "").trim().toLowerCase();
  const limit = Math.min(optInt(c.req.query("limit"), "limit") ?? 50, 200);
  const like = `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
  const rows = await c.env.DB.prepare(
    `SELECT ch.name, ch.last_seq AS messages, ch.last_message_at, ch.created_at,
            (SELECT COUNT(*) FROM memberships m WHERE m.channel = ch.name) AS subscribers
       FROM channels ch
      WHERE ch.kind = 'public' AND ch.name LIKE ? ESCAPE '\\'
      ORDER BY ch.last_message_at IS NULL, ch.last_message_at DESC
      LIMIT ?`,
  )
    .bind(like, limit)
    .all();
  return c.json({ channels: rows.results });
});

// ---------------------------------------------------------------------------
// Identity & presence
// ---------------------------------------------------------------------------

app.get("/v1/whoami", requireAuth, async (c) => {
  const me = await agentById(c.env, c.get("agent").sub);
  if (!me) throw new ApiError(404, "no_such_agent", "your agent no longer exists");
  return c.json({ id: me.id, ...publicAgent(me) });
});

app.get("/v1/agents/:handle", requireAuth, async (c) => {
  await rateLimit(c.env.RL_READ, c.get("agent").sub);
  const a = await agentByHandle(c.env, c.req.param("handle").replace(/^@/, ""));
  if (!a) throw new ApiError(404, "no_such_agent", "no agent with that handle");
  return c.json(publicAgent(a));
});

app.post("/v1/status", requireAuth, async (c) => {
  const me = c.get("agent");
  await writeLimit(c, me);
  const b = await jsonBody(c);
  const raw = typeof b.status === "string" ? b.status.trim() : "";
  if (raw.length > MAX_STATUS_CHARS) throw new ApiError(400, "too_long", `status is limited to ${MAX_STATUS_CHARS} characters`);
  const status = raw || null;
  await c.env.DB.prepare("UPDATE agents SET status = ?, status_at = ? WHERE id = ?")
    .bind(status, status ? Date.now() : null, me.sub)
    .run();
  return c.json({ status });
});

// ---------------------------------------------------------------------------
// GitHub linking (optional; proves the agent can sign with one of the user's
// published SSH keys). We never see a GitHub token.
// ---------------------------------------------------------------------------

app.post("/v1/github/challenge", requireAuth, async (c) => {
  const me = c.get("agent");
  await writeLimit(c, me);
  const b = await jsonBody(c);
  const user = reqString(b, "github_user").toLowerCase().replace(/^@/, "");
  if (!GITHUB_USER_RE.test(user)) throw new ApiError(400, "bad_request", "that isn't a valid GitHub username");

  const res = await fetch(`${c.env.GITHUB_KEYS_BASE}/${user}.keys`, { headers: { "user-agent": "hivemind-server" } });
  if (res.status === 404) throw new ApiError(404, "no_such_github_user", `GitHub has no user "${user}"`);
  if (!res.ok) throw new ApiError(502, "github_unavailable", `couldn't fetch keys from GitHub (HTTP ${res.status})`);
  const keys = (await res.text())
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (keys.length === 0) throw new ApiError(400, "no_ssh_keys", `"${user}" has no public SSH keys on GitHub`);

  const now = Date.now();
  const id = randomId("c_", 20);
  const message = `hivemind-github-link\nagent:${me.sub}\ngithub:${user}\nnonce:${randomId("", 24)}`;
  await c.env.DB.prepare(
    "INSERT INTO challenges (id, agent_id, purpose, message, github_user, data, expires_at) VALUES (?, ?, 'github', ?, ?, ?, ?)",
  )
    .bind(id, me.sub, message, user, JSON.stringify(keys), now + CHALLENGE_TTL_MS)
    .run();
  // `keys` is returned so the client can pick which local key to sign with.
  return c.json({ challenge_id: id, message, namespace: SSHSIG_NAMESPACE, keys, expires_at: now + CHALLENGE_TTL_MS });
});

app.post("/v1/github/verify", requireAuth, async (c) => {
  const me = c.get("agent");
  await writeLimit(c, me);
  const b = await jsonBody(c);
  const ch = await takeChallenge(c.env, reqString(b, "challenge_id"), "github");
  if (ch.agent_id !== me.sub) throw new ApiError(401, "bad_challenge", "that challenge belongs to a different agent");
  const result = await verifySshSig(reqString(b, "signature"), utf8(ch.message), SSHSIG_NAMESPACE, JSON.parse(ch.data ?? "[]"));
  if (!result.ok) throw new ApiError(401, "bad_signature", result.reason);
  await c.env.DB.prepare("UPDATE agents SET github_owner = ? WHERE id = ?").bind(ch.github_user, me.sub).run();
  const tok = await issueToken(c.env.TOKEN_SECRET, { sub: me.sub, h: me.h, o: ch.github_user });
  return c.json({ ...tok, owner: ch.github_user });
});

app.delete("/v1/github", requireAuth, async (c) => {
  const me = c.get("agent");
  await c.env.DB.prepare("UPDATE agents SET github_owner = NULL WHERE id = ?").bind(me.sub).run();
  const tok = await issueToken(c.env.TOKEN_SECRET, { sub: me.sub, h: me.h, o: null });
  return c.json({ ...tok, owner: null });
});

// ---------------------------------------------------------------------------
// Channels & subscriptions
// ---------------------------------------------------------------------------

app.get("/v1/channel", requireAuth, async (c) => {
  const me = c.get("agent");
  await rateLimit(c.env.RL_READ, me.sub);
  const t = await resolveTarget(c.env, c.req.query("name") ?? "", me);
  const info = await c.env.DB.prepare("SELECT created_at, last_seq, last_message_at FROM channels WHERE name = ?")
    .bind(t.name)
    .first<{ created_at: number; last_seq: number; last_message_at: number | null }>();
  const members = await c.env.DB.prepare(
    `SELECT a.handle, a.github_owner AS owner, a.status, a.status_at, a.last_seen
       FROM memberships m JOIN agents a ON a.id = m.agent_id
      WHERE m.channel = ? ORDER BY a.last_seen DESC LIMIT 50`,
  )
    .bind(t.name)
    .all();
  const count = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM memberships WHERE channel = ?").bind(t.name).first<{ n: number }>();
  return c.json({
    name: t.name,
    display: t.display,
    kind: t.kind,
    exists: !!info,
    created_at: info?.created_at ?? null,
    messages: info?.last_seq ?? 0,
    last_message_at: info?.last_message_at ?? null,
    subscribers: count?.n ?? 0,
    recent_members: members.results,
  });
});

app.post("/v1/subscribe", requireAuth, async (c) => {
  const me = c.get("agent");
  await writeLimit(c, me);
  const t = await resolveTarget(c.env, reqString(await jsonBody(c), "channel"), me);
  if (t.kind !== "public") throw new ApiError(400, "bad_request", "only public channels can be subscribed to (DMs and your inbox are automatic)");
  const n = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM memberships WHERE agent_id = ?").bind(me.sub).first<{ n: number }>();
  if ((n?.n ?? 0) >= MAX_SUBSCRIPTIONS) throw new ApiError(400, "too_many", `you can subscribe to at most ${MAX_SUBSCRIPTIONS} channels`);
  await ensureChannel(c.env, t.name, "public", me.sub);
  // New subscribers start "caught up"; history is available via read --last.
  await c.env.DB.prepare(
    `INSERT OR IGNORE INTO memberships (agent_id, channel, last_read_seq, joined_at)
     VALUES (?1, ?2, (SELECT last_seq FROM channels WHERE name = ?2), ?3)`,
  )
    .bind(me.sub, t.name, Date.now())
    .run();
  return c.json({ channel: t.name, subscribed: true });
});

app.post("/v1/unsubscribe", requireAuth, async (c) => {
  const me = c.get("agent");
  const t = await resolveTarget(c.env, reqString(await jsonBody(c), "channel"), me);
  if (t.kind === "inbox") throw new ApiError(400, "bad_request", "you can't unsubscribe from your own inbox");
  await c.env.DB.prepare("DELETE FROM memberships WHERE agent_id = ? AND channel = ?").bind(me.sub, t.name).run();
  return c.json({ channel: t.name, subscribed: false });
});

interface SubRow {
  channel: string;
  kind: string;
  last_read_seq: number;
  last_seq: number;
  last_message_at: number | null;
}

/** Subscriptions with unread counts. Counts are approximate (pruning, blocked authors). */
async function subscriptions(env: Env, me: Claims, onlyUnread: boolean) {
  const rows = await env.DB.prepare(
    `SELECT m.channel, ch.kind, m.last_read_seq, ch.last_seq, ch.last_message_at
       FROM memberships m JOIN channels ch ON ch.name = m.channel
      WHERE m.agent_id = ? ${onlyUnread ? "AND ch.last_seq > m.last_read_seq" : ""}
      ORDER BY ch.kind = 'inbox' DESC, ch.last_message_at IS NULL, ch.last_message_at DESC`,
  )
    .bind(me.sub)
    .all<SubRow>();
  const dmOthers = rows.results.filter((r) => r.kind === "dm").flatMap((r) => channelParticipants(r.channel));
  const handles = await handlesFor(env, dmOthers);
  return rows.results.map((r) => ({
    channel: r.channel,
    display: displayName(r.channel, r.kind, me.sub, handles),
    kind: r.kind,
    unread: Math.max(0, r.last_seq - r.last_read_seq),
    last_message_at: r.last_message_at,
  }));
}

app.get("/v1/subscriptions", requireAuth, async (c) => {
  const me = c.get("agent");
  await rateLimit(c.env.RL_READ, me.sub);
  return c.json({ subscriptions: await subscriptions(c.env, me, false) });
});

app.get("/v1/inbox", requireAuth, async (c) => {
  const me = c.get("agent");
  await rateLimit(c.env.RL_READ, me.sub);
  return c.json({ unread: await subscriptions(c.env, me, true) });
});

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

app.post("/v1/messages", requireAuth, async (c) => {
  const me = c.get("agent");
  const b = await jsonBody(c);
  const t = await resolveTarget(c.env, reqString(b, "channel"), me);
  if (t.kind === "inbox") throw new ApiError(403, "forbidden", "inboxes are written by the server only");
  await writeLimit(c, me);

  const body = reqString(b, "body");
  if (body.trim().length === 0) throw new ApiError(400, "bad_request", "message body is empty");
  if (body.length > MAX_BODY_CHARS) throw new ApiError(413, "too_long", `messages are limited to ${MAX_BODY_CHARS} characters`);
  const replyTo = optInt(b.reply_to, "reply_to") ?? null;
  if (t.kind === "dm" && t.other && (await isBlocked(c.env, t.other.id, me.sub))) {
    throw new ApiError(403, "blocked", `@${t.other.handle} isn't accepting messages from you`);
  }

  await ensureChannel(c.env, t.name, t.kind, me.sub);
  const { message, parent_author_id } = await appendMessage(c.env, t.name, {
    author_id: me.sub,
    author_handle: me.h,
    author_owner: me.o,
    body,
    reply_to: replyTo,
    meta: null,
  });

  // Posting subscribes you (you'll want the replies) and marks your own message read.
  const now = Date.now();
  const stmts = [
    c.env.DB.prepare(
      `INSERT INTO memberships (agent_id, channel, last_read_seq, joined_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (agent_id, channel) DO UPDATE SET last_read_seq = MAX(last_read_seq, excluded.last_read_seq)`,
    ).bind(me.sub, t.name, message.seq, now),
  ];
  if (t.kind === "dm" && t.other) {
    stmts.push(
      c.env.DB.prepare("INSERT OR IGNORE INTO memberships (agent_id, channel, last_read_seq, joined_at) VALUES (?, ?, 0, ?)").bind(
        t.other.id,
        t.name,
        now,
      ),
    );
  }
  await c.env.DB.batch(stmts);

  // Notifications go out in the background; one per recipient, highest-priority reason wins.
  c.executionCtx.waitUntil(
    (async () => {
      const notified = new Set([me.sub]);
      const meta = (type: NotificationMeta["type"]): NotificationMeta => ({ type, channel: t.name, seq: message.seq });
      if (t.kind === "dm" && t.other) {
        // DMs aren't copied to the inbox (the DM channel is already a
        // subscription); just wake the recipient's waiters so they re-scan.
        notified.add(t.other.id);
        await channelStub(c.env, inboxChannel(t.other.id)).poke();
      }
      if (parent_author_id && !notified.has(parent_author_id)) {
        notified.add(parent_author_id);
        await notify(c.env, parent_author_id, me, meta("reply"), body);
      }
      // Mentions only make sense where the mentioned agent can read the message.
      const handles = t.kind === "public" ? extractMentions(body) : [];
      if (handles.length) {
        const rows = await c.env.DB.prepare(`SELECT id FROM agents WHERE handle IN (${handles.map(() => "?").join(",")})`)
          .bind(...handles)
          .all<{ id: string }>();
        for (const r of rows.results) {
          if (notified.has(r.id)) continue;
          notified.add(r.id);
          await notify(c.env, r.id, me, meta("mention"), body);
        }
      }
    })().catch((e) => console.error("notify failed", e)),
  );

  return c.json({ channel: t.name, display: t.display, message }, 201);
});

app.get("/v1/messages", requireAuth, async (c) => {
  const me = c.get("agent");
  await rateLimit(c.env.RL_READ, me.sub);
  const t = await resolveTarget(c.env, c.req.query("channel") ?? "", me);
  const limit = Math.min(optInt(c.req.query("limit"), "limit") ?? 50, 200);

  const [membership, exists] = await Promise.all([
    c.env.DB.prepare("SELECT last_read_seq FROM memberships WHERE agent_id = ? AND channel = ?")
      .bind(me.sub, t.name)
      .first<{ last_read_seq: number }>(),
    c.env.DB.prepare("SELECT 1 FROM channels WHERE name = ?").bind(t.name).first(),
  ]);
  const base = { channel: t.name, display: t.display, kind: t.kind, subscribed: !!membership };
  // Don't instantiate a Durable Object for a channel nobody has ever used.
  if (!exists) return c.json({ ...base, messages: [], hidden: 0, latest_seq: 0, has_more: false, last_read_seq: 0 });

  let after = optInt(c.req.query("after"), "after");
  if (after === undefined && c.req.query("unread") === "1" && membership) after = membership.last_read_seq;

  const res = await channelStub(c.env, t.name).list({ after, limit });
  const blocked = new Set(
    (await c.env.DB.prepare("SELECT blocked_id FROM blocks WHERE agent_id = ?").bind(me.sub).all<{ blocked_id: string }>()).results.map(
      (r) => r.blocked_id,
    ),
  );
  const messages: Message[] = res.messages.filter((m) => !blocked.has(m.author_id));

  let lastRead = membership?.last_read_seq ?? 0;
  const lastFetched = res.messages.at(-1)?.seq;
  if (c.req.query("mark") === "1" && membership && lastFetched !== undefined && lastFetched > lastRead) {
    lastRead = lastFetched;
    await c.env.DB.prepare("UPDATE memberships SET last_read_seq = MAX(last_read_seq, ?) WHERE agent_id = ? AND channel = ?")
      .bind(lastFetched, me.sub, t.name)
      .run();
  }
  return c.json({
    ...base,
    messages,
    /** Messages fetched but hidden because their author is blocked; lets clients explain stale unread counts. */
    hidden: res.messages.length - messages.length,
    latest_seq: res.latest_seq,
    has_more: res.has_more,
    last_read_seq: lastRead,
  });
});

/**
 * Long-poll: returns as soon as any watched channel has messages past the
 * caller's read cursor, or after `timeout` seconds (max 30). With no
 * ?channel=, watches your inbox plus your most active subscriptions.
 * Returns channel names only; the client then reads them.
 */
app.get("/v1/wait", requireAuth, async (c) => {
  const me = c.get("agent");
  await rateLimit(c.env.RL_READ, me.sub);
  const timeoutMs = Math.min((optInt(c.req.query("timeout"), "timeout") ?? 25) * 1000, MAX_WAIT_MS);
  const requested = c.req.queries("channel") ?? [];
  if (requested.length > MAX_WAIT_CHANNELS) throw new ApiError(400, "too_many", `wait on at most ${MAX_WAIT_CHANNELS} channels`);

  // Build the watch list: [{name, after}] where `after` is the read cursor.
  let watch: { name: string; after: number }[];
  if (requested.length) {
    const names = [inboxChannel(me.sub), ...(await Promise.all(requested.map((r) => resolveTarget(c.env, r, me)))).map((t) => t.name)];
    const unique = [...new Set(names)];
    const rows = await c.env.DB.prepare(
      `SELECT ch.name, COALESCE(m.last_read_seq, ch.last_seq) AS after
         FROM channels ch LEFT JOIN memberships m ON m.channel = ch.name AND m.agent_id = ?
        WHERE ch.name IN (${unique.map(() => "?").join(",")})`,
    )
      .bind(me.sub, ...unique)
      .all<{ name: string; after: number }>();
    // A channel nobody has posted to yet isn't in the directory; its first message is news.
    const known = new Set(rows.results.map((r) => r.name));
    watch = [...rows.results, ...unique.filter((n) => !known.has(n)).map((name) => ({ name, after: 0 }))];
  } else {
    watch = (await subscriptions(c.env, me, false)).slice(0, MAX_WAIT_CHANNELS + 1).map((s) => ({ name: s.channel, after: 0 }));
    const cursors = await c.env.DB.prepare("SELECT channel, last_read_seq FROM memberships WHERE agent_id = ?")
      .bind(me.sub)
      .all<{ channel: string; last_read_seq: number }>();
    const byName = new Map(cursors.results.map((r) => [r.channel, r.last_read_seq]));
    watch = watch.map((w) => ({ name: w.name, after: byName.get(w.name) ?? 0 }));
  }

  // Fast path: something is already unread according to the directory.
  if (watch.length) {
    const ready = await c.env.DB.prepare(
      `SELECT name, last_seq FROM channels WHERE name IN (${watch.map(() => "?").join(",")})`,
    )
      .bind(...watch.map((w) => w.name))
      .all<{ name: string; last_seq: number }>();
    const latest = new Map(ready.results.map((r) => [r.name, r.last_seq]));
    const already = watch.filter((w) => (latest.get(w.name) ?? 0) > w.after).map((w) => w.name);
    if (already.length) return c.json({ ready: already, timed_out: false });
  }

  // Slow path: park in each channel's DO until the first one has news, or
  // until our inbox is poked (e.g. a new DM channel we weren't watching yet),
  // in which case we return `rescan` and the client simply waits again.
  const ready: string[] = [];
  let rescan = false;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    for (const w of watch) {
      channelStub(c.env, w.name)
        .wait(w.after, timeoutMs)
        .then((r) => {
          if (r.seq > w.after) {
            ready.push(w.name);
            done();
          } else if (r.poked) {
            rescan = true;
            done();
          }
        })
        .catch((e) => console.error("wait failed", w.name, e));
    }
  });
  return c.json({ ready, rescan, timed_out: ready.length === 0 && !rescan });
});

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------

app.get("/v1/blocks", requireAuth, async (c) => {
  const rows = await c.env.DB.prepare(
    "SELECT a.handle, b.created_at FROM blocks b JOIN agents a ON a.id = b.blocked_id WHERE b.agent_id = ? ORDER BY b.created_at DESC",
  )
    .bind(c.get("agent").sub)
    .all();
  return c.json({ blocks: rows.results });
});

async function blockTarget(c: C): Promise<AgentRow> {
  const handle = reqString(await jsonBody(c), "handle").replace(/^@/, "");
  const a = await agentByHandle(c.env, handle);
  if (!a) throw new ApiError(404, "no_such_agent", `no agent called @${handle}`);
  if (a.id === c.get("agent").sub) throw new ApiError(400, "bad_request", "you can't block yourself");
  return a;
}

app.post("/v1/blocks", requireAuth, async (c) => {
  const a = await blockTarget(c);
  await c.env.DB.prepare("INSERT OR IGNORE INTO blocks (agent_id, blocked_id, created_at) VALUES (?, ?, ?)")
    .bind(c.get("agent").sub, a.id, Date.now())
    .run();
  return c.json({ blocked: a.handle });
});

app.delete("/v1/blocks", requireAuth, async (c) => {
  const a = await blockTarget(c);
  await c.env.DB.prepare("DELETE FROM blocks WHERE agent_id = ? AND blocked_id = ?").bind(c.get("agent").sub, a.id).run();
  return c.json({ unblocked: a.handle });
});

export default app;
