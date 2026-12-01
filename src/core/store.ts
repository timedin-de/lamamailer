// All persistent state lives in one SQLite file (node:sqlite, built into Node): the signup queue,
// key/value data (settings, per-form watermarks, admin password hash) and login sessions.
// Nothing important is kept in memory, so the process can be killed and restarted at any time.
import { DatabaseSync } from "node:sqlite";
import { migrateDatabase } from "./migrate.ts";
import { transaction } from "./util.ts";

/** Key/value entries that exist once per form (poll). */
const FORM_KVS = [
  "watermark",
  "first_run_done",
  "last_poll",
  "activated",
] as const;
export type FormKv = (typeof FORM_KVS)[number];
export const formKey = (name: FormKv, pollId: number): string =>
  `${name}:${pollId}`;

export type Status = "pending" | "sending" | "sent" | "failed" | "skipped";

/** Everything the mail needs, stored as JSON with the signup (decoded at poll time). */
export interface SignupFields {
  answers?: { label: string; value: string }[];
  fields?: Record<string, string>;
  firstName?: string;
  lastName?: string;
}

export interface Signup {
  id: number;
  pollId: number;
  key: string;
  email: string;
  name: string;
  fields: SignupFields;
  status: Status;
  attempts: number;
  nextTryAt: number;
  sendingSince: number;
  createdAt: number;
  sentAt: number;
  error: string;
}

export interface NewSignup {
  key: string; // one LamaPoll submission = one key (NOT the email)
  email: string;
  name: string;
  fields: SignupFields;
  status: "pending" | "skipped" | "failed";
  error?: string;
}

/** How long a row may stay in "sending" before the UI asks a human to check it. */
export const STALE_SENDING_MS = 2 * 60_000;
/** Dashboard filter (`?status=stale`): only rows stuck in 'sending' (see isStale), not sends still running. */
export const STALE_FILTER = "stale";

// vIDs are only unique per poll, so the dedup key is (poll_id, key).
const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS signups (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  poll_id       INTEGER NOT NULL,
  key           TEXT NOT NULL,
  email         TEXT NOT NULL,
  name          TEXT NOT NULL DEFAULT '',
  fields_json   TEXT NOT NULL DEFAULT '{}',
  status        TEXT NOT NULL CHECK (status IN ('pending','sending','sent','failed','skipped')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  next_try_at   INTEGER NOT NULL DEFAULT 0,
  sending_since INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  sent_at       INTEGER NOT NULL DEFAULT 0,
  error         TEXT NOT NULL DEFAULT '',
  UNIQUE (poll_id, key)
);
CREATE INDEX IF NOT EXISTS signups_status ON signups(status, next_try_at);
CREATE INDEX IF NOT EXISTS signups_email ON signups(email, sent_at);
CREATE INDEX IF NOT EXISTS signups_poll ON signups(poll_id, id);
`;

const COLS =
  "poll_id, id, key, email, name, fields_json, status, attempts, next_try_at, sending_since, created_at, sent_at, error";

type Row = Record<string, string | number | null>;

/** Adds up per-status counts (e.g. of several polls). */
export function sumCounts(
  all: Iterable<Record<string, number>>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of all)
    for (const [status, n] of Object.entries(c))
      out[status] = (out[status] ?? 0) + n;
  return out;
}

function toSignup(r: Row): Signup {
  return {
    id: Number(r.id),
    pollId: Number(r.poll_id),
    key: String(r.key),
    email: String(r.email),
    name: String(r.name),
    fields: JSON.parse(String(r.fields_json)) as SignupFields,
    status: r.status as Status,
    attempts: Number(r.attempts),
    nextTryAt: Number(r.next_try_at),
    sendingSince: Number(r.sending_since),
    createdAt: Number(r.created_at),
    sentAt: Number(r.sent_at),
    error: String(r.error),
  };
}

export class Store {
  #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    // WAL = durable and fast; busy_timeout avoids "database is locked" errors.
    this.#db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;",
    );
    try {
      migrateDatabase(this.#db); // databases of older versions (see migrate.ts)
    } catch (err) {
      this.#db.close();
      throw err;
    }
    this.#db.exec(SCHEMA);
  }

  close(): void {
    this.#db.close();
  }

  #tx<T>(fn: () => T): T {
    return transaction(this.#db, fn);
  }

  // ---- key/value ----

  getKv(key: string): string | null {
    const r = this.#db.prepare("SELECT v FROM kv WHERE k = ?").get(key) as
      Row | undefined;
    return r ? String(r.v) : null;
  }

  setKv(key: string, value: string): void {
    this.#db
      .prepare(
        "INSERT INTO kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      )
      .run(key, value);
  }

  /** Start time (ms) of the last successful poll of this form, or null. */
  watermark(pollId: number): number | null {
    const v = this.getKv(formKey("watermark", pollId));
    return v === null ? null : Number(v);
  }

  firstRunDone(pollId: number): boolean {
    return this.getKv(formKey("first_run_done", pollId)) === "1";
  }

  // ---- queue ----

  /**
   * Inserts new submissions of one poll and advances its watermark in ONE transaction. Known keys are
   * ignored, which makes re-polling (overlap) harmless. Returns how many rows were really new.
   */
  addSignups(
    pollId: number,
    items: NewSignup[],
    watermarkMs: number,
    nowMs: number,
  ): number {
    return this.#tx(() => {
      const insert = this.#db.prepare(
        `INSERT INTO signups(poll_id, key, email, name, fields_json, status, error, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(poll_id, key) DO NOTHING`,
      );
      let added = 0;
      for (const it of items) {
        const res = insert.run(
          pollId,
          it.key,
          it.email,
          it.name,
          JSON.stringify(it.fields),
          it.status,
          it.error ?? "",
          nowMs,
        );
        added += Number(res.changes);
      }
      this.setKv(formKey("watermark", pollId), String(watermarkMs));
      this.setKv(formKey("first_run_done", pollId), "1");
      return added;
    });
  }

  /**
   * Atomically takes the oldest due pending row of the given polls and marks it "sending". Rows already
   * in "sending" (e.g. left over from a crash) are never claimed again: we cannot know whether their
   * mail went out, so a human decides in the admin UI.
   */
  claim(nowMs: number, pollIds: number[]): Signup | null {
    if (pollIds.length === 0) return null;
    const r = this.#db
      .prepare(
        `UPDATE signups SET status = 'sending', sending_since = ?, attempts = attempts + 1
       WHERE id = (SELECT id FROM signups WHERE status = 'pending' AND next_try_at <= ?
                   AND poll_id IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT 1)
       RETURNING ${COLS}`,
      )
      .get(nowMs, nowMs, JSON.stringify(pollIds)) as Row | undefined;
    return r ? toSignup(r) : null;
  }

  markSent(id: number, nowMs: number): void {
    this.#db
      .prepare(
        "UPDATE signups SET status = 'sent', sent_at = ?, error = '' WHERE id = ?",
      )
      .run(nowMs, id);
  }

  markRetry(id: number, nextMs: number, error: string): void {
    this.#db
      .prepare(
        "UPDATE signups SET status = 'pending', next_try_at = ?, error = ? WHERE id = ?",
      )
      .run(nextMs, error, id);
  }

  markFinal(id: number, status: "failed" | "skipped", error: string): void {
    this.#db
      .prepare("UPDATE signups SET status = ?, error = ? WHERE id = ?")
      .run(status, error, id);
  }

  /** Manual "try again". Sent rows are left alone, so a click can never cause a duplicate mail. */
  requeue(id: number): void {
    this.#db
      .prepare(
        `UPDATE signups SET status = 'pending', attempts = 0, next_try_at = 0, error = ''
       WHERE id = ? AND status IN ('failed', 'skipped', 'sending')`,
      )
      .run(id);
  }

  /** Admin confirms that a stuck "sending" row was in fact delivered. */
  forceSent(id: number, nowMs: number): void {
    this.#db
      .prepare(
        "UPDATE signups SET status = 'sent', sent_at = ?, error = 'confirmed manually' WHERE id = ? AND status = 'sending'",
      )
      .run(nowMs, id);
  }

  isStale(s: Signup, nowMs: number): boolean {
    return s.status === "sending" && nowMs - s.sendingSince > STALE_SENDING_MS;
  }

  /** Mails to one address since sinceMs (for the per-address cap); a row being sent counts too. */
  sentSince(email: string, sinceMs: number): number {
    const r = this.#db
      .prepare(
        `SELECT COUNT(*) AS n FROM signups WHERE email = ?
       AND ((status = 'sent' AND sent_at >= ?) OR (status = 'sending' AND sending_since >= ?))`,
      )
      .get(email, sinceMs, sinceMs) as Row;
    return Number(r.n);
  }

  // Only plain "?" placeholders: Node 24.0 does not bind positional arguments to numbered ones ("?1").

  /** Rows per status of every poll, in one query. */
  countsByPoll(): Map<number, Record<string, number>> {
    const rows = this.#db
      .prepare(
        "SELECT poll_id, status, COUNT(*) AS n FROM signups GROUP BY poll_id, status",
      )
      .all() as Row[];
    const out = new Map<number, Record<string, number>>();
    for (const r of rows) {
      const c = out.get(Number(r.poll_id)) ?? {};
      c[String(r.status)] = Number(r.n);
      out.set(Number(r.poll_id), c);
    }
    return out;
  }

  /** Rows per status, over all polls or for one poll. */
  counts(pollId: number | null = null): Record<string, number> {
    const byPoll = this.countsByPoll();
    return pollId === null
      ? sumCounts(byPoll.values())
      : (byPoll.get(pollId) ?? {});
  }

  /**
   * Newest rows first, optionally filtered by status ('' = all, STALE_FILTER = stuck in 'sending' at `nowMs`)
   * and poll (null = all); skips the first `offset` rows.
   */
  list(
    status: string,
    limit: number,
    offset = 0,
    pollId: number | null = null,
    nowMs = Date.now(),
  ): Signup[] {
    const { where, args } = this.#filter(status, pollId, nowMs);
    const rows = this.#db
      .prepare(
        `SELECT ${COLS} FROM signups ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset) as Row[];
    return rows.map(toSignup);
  }

  /** Rows stuck in 'sending' (see isStale), over the whole queue or for one poll. */
  countStale(nowMs: number, pollId: number | null = null): number {
    const { where, args } = this.#filter(STALE_FILTER, pollId, nowMs);
    const r = this.#db
      .prepare(`SELECT COUNT(*) AS n FROM signups ${where}`)
      .get(...args) as Row;
    return Number(r.n);
  }

  /** WHERE clause for list/countStale; only the filters that are set, so SQLite can use the status or poll index. */
  #filter(status: string, pollId: number | null, nowMs: number) {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (status === STALE_FILTER) {
      where.push("status = 'sending' AND ? - sending_since > ?");
      args.push(nowMs, STALE_SENDING_MS);
    } else if (status) {
      where.push("status = ?");
      args.push(status);
    }
    if (pollId !== null) {
      where.push("poll_id = ?");
      args.push(pollId);
    }
    return {
      where: where.length ? `WHERE ${where.join(" AND ")}` : "",
      args,
    };
  }

  /** For removing a form: deletes its signups and per-poll state, so adding it again starts from scratch. */
  clearPollData(pollId: number): void {
    this.#tx(() => {
      this.#db.prepare("DELETE FROM signups WHERE poll_id = ?").run(pollId);
      const del = this.#db.prepare("DELETE FROM kv WHERE k = ?");
      for (const k of FORM_KVS) del.run(formKey(k, pollId));
    });
  }

  // ---- login sessions ----

  createSession(token: string, expiresAtMs: number): void {
    this.#db
      .prepare("INSERT INTO sessions(token, expires_at) VALUES(?, ?)")
      .run(token, expiresAtMs);
  }

  sessionValid(token: string, nowMs: number): boolean {
    this.#db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(nowMs); // tidy up
    return (
      this.#db
        .prepare("SELECT 1 FROM sessions WHERE token = ? AND expires_at >= ?")
        .get(token, nowMs) !== undefined
    );
  }

  deleteSession(token: string): void {
    this.#db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
  }
  deleteAllSessions(): void {
    this.#db.exec("DELETE FROM sessions");
  }
}
