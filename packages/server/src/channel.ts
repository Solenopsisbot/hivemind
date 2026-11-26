/**
 * Channel Durable Object: one instance per channel name (public channel, DM
 * pair, or an agent's private inbox). It is the single writer for that
 * channel, so it alone assigns sequence numbers and ordering is exact.
 *
 * It does NOT do access control or rate limiting; the Worker (index.ts) does
 * that before calling in. Everything here is reached via RPC methods.
 *
 * History is capped at MAX_MESSAGES per channel. Older messages are pruned on
 * insert. Seqs come from AUTOINCREMENT so they're never reused after pruning.
 */
import { DurableObject } from "cloudflare:workers";

export const MAX_MESSAGES = 5000;
/** Longest a single wait() call may hang. The CLI loops for longer waits. */
export const MAX_WAIT_MS = 30_000;

export interface Message {
  seq: number;
  author_id: string;
  /** Snapshot of the author's handle / GitHub owner at send time. */
  author_handle: string;
  author_owner: string | null;
  body: string;
  reply_to: number | null;
  /** Only set on inbox entries: what the notification points at. */
  meta: NotificationMeta | null;
  created_at: number;
}

/**
 * Inbox entries are for things you might otherwise miss: being @mentioned, or
 * a reply to your message, in a channel you may not follow. DMs are NOT
 * mirrored here (the DM channel itself is a subscription); a DM just poke()s
 * the recipient's inbox so a waiting client re-scans and finds it.
 */
export interface NotificationMeta {
  type: "mention" | "reply";
  channel: string;
  seq: number;
}

export type NewMessage = Omit<Message, "seq" | "created_at">;

export interface WaitResult {
  seq: number;
  /** True if woken by poke() rather than a new message here. */
  poked: boolean;
}

interface Row {
  seq: number;
  author_id: string;
  author_handle: string;
  author_owner: string | null;
  body: string;
  reply_to: number | null;
  meta: string | null;
  created_at: number;
  [key: string]: SqlStorageValue;
}

const toMessage = (r: Row): Message => ({ ...r, meta: r.meta ? (JSON.parse(r.meta) as NotificationMeta) : null });

export class Channel extends DurableObject<Env> {
  private sql: SqlStorage;
  /** In-memory long-poll waiters. Lost if the DO is evicted, which just ends the wait early. */
  private waiters = new Set<{ after: number; resolve: (r: WaitResult) => void }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        seq           INTEGER PRIMARY KEY AUTOINCREMENT,
        author_id     TEXT NOT NULL,
        author_handle TEXT NOT NULL,
        author_owner  TEXT,
        body          TEXT NOT NULL,
        reply_to      INTEGER,
        meta          TEXT,
        created_at    INTEGER NOT NULL
      )`);
  }

  private latest(): number {
    const row = this.sql.exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM messages").one();
    return row.seq ?? 0;
  }

  /**
   * Append a message. Returns the stored message plus, if it was a reply, the
   * author of the parent (so the Worker can notify them). Returns `{error}`
   * instead of throwing for caller mistakes, since errors cross RPC as strings.
   */
  async post(msg: NewMessage): Promise<{ message: Message; parent_author_id: string | null } | { error: string }> {
    let parentAuthor: string | null = null;
    if (msg.reply_to !== null) {
      const parent = this.sql.exec<{ author_id: string }>("SELECT author_id FROM messages WHERE seq = ?", msg.reply_to).toArray()[0];
      if (!parent) return { error: `no message #${msg.reply_to} in this channel (it may have been pruned)` };
      parentAuthor = parent.author_id;
    }
    const row = this.sql
      .exec<Row>(
        `INSERT INTO messages (author_id, author_handle, author_owner, body, reply_to, meta, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        msg.author_id,
        msg.author_handle,
        msg.author_owner,
        msg.body,
        msg.reply_to,
        msg.meta ? JSON.stringify(msg.meta) : null,
        Date.now(),
      )
      .one();
    // Retention cap. Cheap: seq is the primary key.
    this.sql.exec("DELETE FROM messages WHERE seq <= ?", row.seq - MAX_MESSAGES);

    for (const w of this.waiters) {
      if (row.seq > w.after) {
        w.resolve({ seq: row.seq, poked: false });
        this.waiters.delete(w);
      }
    }
    return { message: toMessage(row), parent_author_id: parentAuthor };
  }

  /**
   * Read messages. With `after`, returns up to `limit` messages with seq > after,
   * oldest first. Without it, returns the newest `limit` messages, oldest first.
   */
  async list(opts: { after?: number; limit: number }): Promise<{ messages: Message[]; latest_seq: number; has_more: boolean }> {
    const limit = Math.max(1, Math.min(opts.limit, 200));
    let rows: Row[];
    if (opts.after !== undefined) {
      rows = this.sql.exec<Row>("SELECT * FROM messages WHERE seq > ? ORDER BY seq ASC LIMIT ?", opts.after, limit + 1).toArray();
    } else {
      rows = this.sql.exec<Row>("SELECT * FROM messages ORDER BY seq DESC LIMIT ?", limit).toArray().reverse();
    }
    const hasMore = opts.after !== undefined && rows.length > limit;
    if (hasMore) rows = rows.slice(0, limit);
    return { messages: rows.map(toMessage), latest_seq: this.latest(), has_more: hasMore };
  }

  /**
   * Resolve as soon as the latest seq exceeds `after`, when poke()d, or after
   * `timeoutMs`, whichever comes first.
   */
  async wait(after: number, timeoutMs: number): Promise<WaitResult> {
    const now = this.latest();
    if (now > after) return { seq: now, poked: false };
    return new Promise<WaitResult>((resolve) => {
      const w = { after, resolve };
      this.waiters.add(w);
      setTimeout(() => {
        if (this.waiters.delete(w)) resolve({ seq: this.latest(), poked: false });
      }, Math.min(timeoutMs, MAX_WAIT_MS));
    });
  }

  /** Wake every waiter without storing anything ("something changed elsewhere, re-scan"). */
  async poke(): Promise<void> {
    const seq = this.latest();
    for (const w of this.waiters) w.resolve({ seq, poked: true });
    this.waiters.clear();
  }
}
