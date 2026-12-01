// Brings databases written by older versions up to date. Runs before Store creates its schema.
// Each step uses the schema of ITS target version (frozen here), never the current one from store.ts.
import type { DatabaseSync } from "node:sqlite";
import { errorMessage, transaction } from "./util.ts";

type Row = Record<string, string | number | null>;

export function migrateDatabase(db: DatabaseSync): void {
  if (isV11(db)) migrateV11(db);
}

/** A 1.1 database: a signups table without poll_id (there was only one poll). */
function isV11(db: DatabaseSync): boolean {
  const cols = db.prepare("PRAGMA table_info(signups)").all() as Row[];
  return cols.length > 0 && !cols.some((c) => c.name === "poll_id");
}

// ---- 1.1 -> 1.2: one poll -> several forms ----

const V12_SIGNUPS = `
CREATE TABLE signups (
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
);`;
const V11_COLS =
  "id, key, email, name, fields_json, status, attempts, next_try_at, sending_since, created_at, sent_at, error";
// kv entries that 1.2 keeps per form as "<name>:<pollId>".
const V11_POLL_KVS = ["watermark", "first_run_done", "last_poll", "activated"];

/**
 * The poll configured in 1.1 settings, 0 if none. Throws if the settings cannot be read: guessing "no poll"
 * would delete every signup, so the migration must not start.
 */
function configuredPoll(db: DatabaseSync): number {
  const r = db.prepare("SELECT v FROM kv WHERE k = 'settings'").get() as
    Row | undefined;
  if (!r) return 0;
  const s: unknown = JSON.parse(String(r.v));
  if (typeof s !== "object" || s === null || Array.isArray(s))
    throw new Error("stored settings are not a JSON object");
  return Number((s as { pollId?: unknown }).pollId) || 0;
}

/**
 * Every signup and the per-poll state (watermark, ...) belong to the poll that was configured. Without a
 * configured poll there is nothing to keep.
 */
function migrateV11(db: DatabaseSync): void {
  let pollId: number;
  try {
    pollId = configuredPoll(db);
  } catch (err) {
    throw new Error(
      `Migration der 1.1-Datenbank abgebrochen, die gespeicherten Einstellungen sind unlesbar: ${errorMessage(err)}`,
      { cause: err },
    );
  }
  transaction(db, () => {
    db.exec("ALTER TABLE signups RENAME TO signups_legacy");
    db.exec(V12_SIGNUPS);
    if (pollId)
      db.prepare(
        `INSERT INTO signups(poll_id, ${V11_COLS}) SELECT ?, ${V11_COLS} FROM signups_legacy`,
      ).run(pollId);
    // Dropping the old table drops its AUTOINCREMENT counter too: carry it over, so new signups never
    // get the id of a deleted one (an old dashboard page could otherwise retry the wrong row).
    const seq = db
      .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'signups_legacy'")
      .get() as Row | undefined;
    if (seq) {
      db.exec("DELETE FROM sqlite_sequence WHERE name = 'signups'");
      db.prepare(
        "INSERT INTO sqlite_sequence(name, seq) VALUES ('signups', ?)",
      ).run(Number(seq.seq));
    }
    db.exec("DROP TABLE signups_legacy"); // drops its indexes too
    for (const k of V11_POLL_KVS) {
      if (pollId)
        db.prepare("UPDATE kv SET k = ? WHERE k = ?").run(`${k}:${pollId}`, k);
      else db.prepare("DELETE FROM kv WHERE k = ?").run(k);
    }
  });
}
