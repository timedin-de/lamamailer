import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store, formKey, type NewSignup } from "../src/core/store.ts";
import { tempDir } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const P = 42; // the poll most tests use
const p = (key: string, email: string): NewSignup => ({
  key,
  email,
  name: "N",
  fields: { answers: [] },
  status: "pending",
});

function open() {
  const path = join(tempDir(), "t.db");
  return { path, store: new Store(path) };
}
function seed(store: Store, ...emails: string[]) {
  store.addSignups(
    P,
    emails.map((e, i) => p(`id:${i + 1}`, e)),
    T0,
    T0,
  );
}

test("kv values persist across reopen", () => {
  const { path, store } = open();
  assert.equal(store.getKv("k"), null);
  store.setKv("k", "one");
  store.setKv("k", "two");
  store.close();
  const again = new Store(path);
  assert.equal(again.getKv("k"), "two");
});

test("addSignups inserts, lists newest first and ignores known keys", () => {
  const { store } = open();
  assert.equal(
    store.addSignups(P, [p("id:1", "a@x.de"), p("id:2", "b@x.de")], T0, T0),
    2,
  );
  assert.equal(
    store.addSignups(P, [p("id:1", "a@x.de"), p("id:3", "c@x.de")], T0, T0),
    1,
  ); // overlap re-poll
  assert.deepEqual(
    store.list("", 10).map((r) => r.key),
    ["id:3", "id:2", "id:1"],
  );
  assert.equal(store.list("", 1)[0].pollId, P);
});

test("the same email with different keys is two signups (one mail per submission)", () => {
  const { store } = open();
  assert.equal(
    store.addSignups(P, [p("id:1", "a@x.de"), p("id:2", "a@x.de")], T0, T0),
    2,
  );
});

test("the same vID in two polls is two signups; watermark and first run are per poll", () => {
  const { store } = open();
  assert.equal(store.addSignups(42, [p("id:1", "a@x.de")], T0, T0), 1);
  assert.equal(store.watermark(43), null);
  assert.equal(store.firstRunDone(43), false);
  assert.equal(store.addSignups(43, [p("id:1", "a@x.de")], T0 + 5, T0), 1);
  assert.deepEqual([store.watermark(42), store.watermark(43)], [T0, T0 + 5]);
  assert.equal(store.list("", 10).length, 2);
});

test("rows and watermark commit together; a bad row rolls everything back", () => {
  const { store } = open();
  assert.equal(store.watermark(P), null);
  assert.equal(store.firstRunDone(P), false);
  assert.throws(() =>
    store.addSignups(
      P,
      [
        p("id:1", "a@x.de"),
        { ...p("id:2", "b@x.de"), status: "bogus" as never },
      ],
      T0,
      T0,
    ),
  );
  assert.equal(store.watermark(P), null);
  assert.equal(store.list("", 10).length, 0);
  store.addSignups(P, [], T0, T0);
  assert.equal(store.watermark(P), T0);
  assert.equal(store.firstRunDone(P), true);
});

test("stores structured fields and returns them parsed", () => {
  const { store } = open();
  store.addSignups(
    P,
    [
      {
        ...p("id:1", "a@x.de"),
        fields: { answers: [{ label: "q", value: "a" }], fields: { V1: "x" } },
      },
    ],
    T0,
    T0,
  );
  assert.deepEqual(store.list("", 1)[0].fields, {
    answers: [{ label: "q", value: "a" }],
    fields: { V1: "x" },
  });
});

test("claim is FIFO, flips to sending and never hands a row out twice", () => {
  const { store } = open();
  assert.equal(store.claim(T0, [P]), null);
  seed(store, "a@x.de", "b@x.de");
  const first = store.claim(T0, [P])!,
    second = store.claim(T0, [P])!;
  assert.deepEqual([first.key, second.key], ["id:1", "id:2"]);
  assert.equal(store.claim(T0, [P]), null);
  assert.equal(first.status, "sending");
  assert.equal(first.attempts, 1);
  assert.equal(first.sendingSince, T0);
});

test("claim only takes rows of the given polls", () => {
  const { store } = open();
  store.addSignups(42, [p("id:1", "a@x.de")], T0, T0);
  store.addSignups(43, [p("id:1", "b@x.de")], T0, T0);
  assert.equal(store.claim(T0, []), null);
  assert.equal(store.claim(T0, [43])!.email, "b@x.de");
  assert.equal(store.claim(T0, [43]), null);
  assert.equal(store.claim(T0, [42, 43])!.email, "a@x.de");
});

test("claim ignores rows that are not due yet and non-pending rows", () => {
  const { store } = open();
  store.addSignups(
    P,
    [{ ...p("id:s", "s@x.de"), status: "skipped" }, p("id:1", "a@x.de")],
    T0,
    T0,
  );
  const row = store.claim(T0, [P])!;
  assert.equal(row.key, "id:1");
  store.markRetry(row.id, T0 + 60_000, "smtp down");
  assert.equal(store.claim(T0 + 30_000, [P]), null);
  const again = store.claim(T0 + 60_000, [P])!;
  assert.equal(again.attempts, 2);
  assert.equal(again.error, "smtp down");
});

test("markSent / markFinal record the outcome", () => {
  const { store } = open();
  seed(store, "a@x.de", "b@x.de");
  const a = store.claim(T0, [P])!,
    b = store.claim(T0, [P])!;
  store.markSent(a.id, T0 + 1000);
  store.markFinal(b.id, "failed", "mailbox unknown");
  const rows = Object.fromEntries(store.list("", 10).map((r) => [r.key, r]));
  assert.equal(rows["id:1"].status, "sent");
  assert.equal(rows["id:1"].sentAt, T0 + 1000);
  assert.equal(rows["id:2"].status, "failed");
  assert.equal(rows["id:2"].error, "mailbox unknown");
});

test("requeue resets failed rows but never touches sent ones", () => {
  const { store } = open();
  seed(store, "a@x.de", "b@x.de");
  const a = store.claim(T0, [P])!,
    b = store.claim(T0, [P])!;
  store.markSent(a.id, T0);
  store.markFinal(b.id, "failed", "boom");
  store.requeue(a.id);
  store.requeue(b.id);
  const rows = Object.fromEntries(store.list("", 10).map((r) => [r.key, r]));
  assert.equal(rows["id:1"].status, "sent");
  assert.equal(rows["id:2"].status, "pending");
  assert.equal(rows["id:2"].attempts, 0);
  assert.equal(rows["id:2"].error, "");
});

test("forceSent only works on rows stuck in sending", () => {
  const { store } = open();
  seed(store, "a@x.de", "b@x.de");
  const a = store.claim(T0, [P])!;
  store.forceSent(a.id, T0);
  store.forceSent(store.list("pending", 5)[0].id, T0); // pending: ignored
  assert.equal(store.list("sent", 10).length, 1);
  assert.equal(store.list("sent", 10)[0].error, "confirmed manually");
});

test("a row stuck in sending survives a restart and is NOT claimed again", () => {
  const { path, store } = open();
  seed(store, "a@x.de");
  store.claim(T0, [P]); // crash while sending
  store.close();
  const again = new Store(path);
  assert.equal(again.claim(T0 + 3_600_000, [P]), null);
  const [row] = again.list("sending", 5);
  assert.equal(again.isStale(row, T0 + 3_600_000), true);
  assert.equal(again.isStale(row, T0 + 1000), false);
});

test("sentSince counts mails per address inside the window, across polls", () => {
  const { store } = open();
  seed(store, "a@x.de", "a@x.de", "b@x.de");
  const one = store.claim(T0, [P])!,
    two = store.claim(T0 + 600_000, [P])!,
    other = store.claim(T0, [P])!;
  store.markSent(one.id, T0);
  store.markSent(two.id, T0 + 600_000);
  store.markSent(other.id, T0);
  const now = T0 + 1_800_000;
  assert.equal(store.sentSince("a@x.de", now - 3_600_000), 2);
  assert.equal(store.sentSince("a@x.de", now - 1_500_000), 1);
  assert.equal(store.sentSince("nobody@x.de", now - 3_600_000), 0);
  store.addSignups(43, [p("id:9", "a@x.de")], T0, T0);
  store.markSent(store.claim(T0, [43])!.id, now);
  assert.equal(store.sentSince("a@x.de", now - 3_600_000), 3);
});

test("counts and status filter, overall and per poll", () => {
  const { store } = open();
  store.addSignups(
    P,
    [p("id:1", "a@x.de"), { ...p("id:2", "b@x.de"), status: "skipped" }],
    T0,
    T0,
  );
  store.addSignups(43, [p("id:1", "c@x.de")], T0, T0);
  assert.deepEqual(store.counts(), { pending: 2, skipped: 1 });
  assert.deepEqual(store.counts(43), { pending: 1 });
  assert.equal(store.list("skipped", 10)[0].key, "id:2");
  assert.deepEqual(
    store.list("pending", 10, 0, 43).map((r) => r.email),
    ["c@x.de"],
  );
  assert.deepEqual(
    store.list("", 10, 0, P).map((r) => r.email),
    ["b@x.de", "a@x.de"],
  );
});

test("list pages with an offset; countStale counts stuck rows across all pages", () => {
  const { store } = open();
  seed(store, "a@x.de", "b@x.de", "c@x.de", "d@x.de", "e@x.de");
  assert.deepEqual(
    store.list("", 2, 2).map((r) => r.key),
    ["id:3", "id:2"],
  );
  assert.deepEqual(
    store.list("pending", 2, 4).map((r) => r.key),
    ["id:1"],
  );
  store.claim(T0, [P]);
  store.claim(T0, [P]);
  assert.equal(store.countStale(T0 + 1000), 0);
  assert.equal(store.countStale(T0 + 3_600_000), 2);
});

test('the "stale" filter lists only rows stuck in sending, not sends still running', () => {
  const { store } = open();
  seed(store, "a@x.de", "b@x.de", "c@x.de");
  store.addSignups(43, [p("id:9", "d@x.de")], T0, T0);
  const old = store.claim(T0, [P])!;
  store.claim(T0, [43]);
  const now = T0 + 3_600_000;
  store.claim(now, [P]); // running right now
  assert.deepEqual(
    store.list("stale", 10, 0, null, now).map((r) => r.email),
    ["d@x.de", old.email],
  );
  assert.deepEqual(
    store.list("stale", 10, 0, P, now).map((r) => r.email),
    [old.email],
  );
  assert.equal(store.countStale(now, P), 1);
  assert.equal(store.countStale(now, 43), 1);
});

test("sessions are valid until they expire and can be deleted", () => {
  const { store } = open();
  store.createSession("tok", T0 + 1000);
  assert.equal(store.sessionValid("tok", T0), true);
  assert.equal(store.sessionValid("tok", T0 + 2000), false);
  assert.equal(store.sessionValid("nope", T0), false);
  store.createSession("tok2", T0 + 1000);
  store.deleteSession("tok2");
  assert.equal(store.sessionValid("tok2", T0), false);
});

test("clearPollData removes the signups and state of one poll only", () => {
  const s = new Store(join(tempDir(), "t.db"));
  s.addSignups(42, [p("id:1", "a@x.de"), p("id:2", "b@x.de")], 1000, 1000);
  s.addSignups(43, [p("id:1", "c@x.de")], 2000, 2000);
  for (const id of [42, 43])
    for (const k of ["last_poll", "activated"] as const)
      s.setKv(formKey(k, id), "1");
  for (const k of ["settings", "admin_hash"]) s.setKv(k, "1");
  s.createSession("tok", 5000);
  s.clearPollData(42);
  assert.deepEqual(
    s.list("", 10).map((r) => r.email),
    ["c@x.de"],
  );
  assert.deepEqual(
    [
      s.watermark(42),
      s.firstRunDone(42),
      s.getKv(formKey("last_poll", 42)),
      s.getKv(formKey("activated", 42)),
    ],
    [null, false, null, null],
  );
  assert.deepEqual(
    [
      s.watermark(43),
      s.firstRunDone(43),
      s.getKv(formKey("last_poll", 43)),
      s.getKv(formKey("activated", 43)),
    ],
    [2000, true, "1", "1"],
  );
  assert.deepEqual(
    [s.getKv("settings"), s.getKv("admin_hash"), s.sessionValid("tok", 1000)],
    ["1", "1", true],
  );
});

/** A database as written by version 1.1.0 (one poll, no poll_id column). */
function legacyDb(path: string, settings: object | string | null) {
  const db = new DatabaseSync(path);
  db.exec(`
CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE sessions (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE TABLE signups (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  key           TEXT NOT NULL UNIQUE,
  email         TEXT NOT NULL,
  name          TEXT NOT NULL DEFAULT '',
  fields_json   TEXT NOT NULL DEFAULT '{}',
  status        TEXT NOT NULL CHECK (status IN ('pending','sending','sent','failed','skipped')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  next_try_at   INTEGER NOT NULL DEFAULT 0,
  sending_since INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  sent_at       INTEGER NOT NULL DEFAULT 0,
  error         TEXT NOT NULL DEFAULT ''
);
CREATE INDEX signups_status ON signups(status, next_try_at);
CREATE INDEX signups_email ON signups(email, sent_at);
INSERT INTO signups(key, email, status, attempts, created_at, sent_at) VALUES ('id:1', 'a@x.de', 'sent', 1, 1000, 2000);
INSERT INTO signups(key, email, status, created_at) VALUES ('id:2', 'b@x.de', 'pending', 3000);
INSERT INTO kv VALUES ('watermark', '5000'), ('first_run_done', '1'), ('last_poll', '{"ok":true}'), ('activated', '1'), ('admin_hash', 'h');
`);
  if (settings)
    db.prepare("INSERT INTO kv VALUES ('settings', ?)").run(
      typeof settings === "string" ? settings : JSON.stringify(settings),
    );
  db.close();
}

test("a 1.1 database is migrated: rows and state belong to the configured poll", () => {
  const path = join(tempDir(), "old.db");
  legacyDb(path, { pollId: 42, apiKey: "k" });
  const store = new Store(path);
  const rows = store.list("", 10);
  assert.deepEqual(
    rows.map((r) => [r.id, r.key, r.pollId, r.status, r.sentAt]),
    [
      [2, "id:2", 42, "pending", 0],
      [1, "id:1", 42, "sent", 2000],
    ],
  );
  assert.deepEqual(
    [
      store.watermark(42),
      store.firstRunDone(42),
      store.getKv(formKey("last_poll", 42)),
      store.getKv(formKey("activated", 42)),
      store.getKv("watermark"),
      store.getKv("admin_hash"),
    ],
    [5000, true, '{"ok":true}', "1", null, "h"],
  );
  assert.equal(store.claim(9999, [42])!.key, "id:2");
  store.addSignups(42, [p("id:3", "c@x.de")], 6000, 6000); // new ids continue after the old ones
  assert.equal(store.list("", 1)[0].id, 3);
  store.close();
  assert.equal(new Store(path).list("", 10).length, 3); // reopening does not migrate again
});

test("a 1.1 database with unreadable settings is not migrated and loses nothing", () => {
  for (const bad of ["{not json", "null", "[]"]) {
    const path = join(tempDir(), "old.db");
    legacyDb(path, bad);
    assert.throws(() => new Store(path));
    const db = new DatabaseSync(path);
    const count = (sql: string) =>
      Number((db.prepare(sql).get() as { n: number }).n);
    assert.equal(count("SELECT COUNT(*) AS n FROM signups"), 2); // still the old table
    assert.equal(
      count("SELECT COUNT(*) AS n FROM kv WHERE k = 'watermark'"),
      1,
    );
    db.close();
  }
});

test("a 1.1 database without a configured poll drops the per-poll state", () => {
  const path = join(tempDir(), "old.db");
  legacyDb(path, null);
  const store = new Store(path);
  assert.deepEqual(store.list("", 10), []);
  assert.equal(store.getKv("watermark"), null);
  assert.equal(store.getKv("admin_hash"), "h");
});

test("after the 1.1 migration new ids never reuse ids of deleted signups", () => {
  for (const settings of [{ pollId: 42 }, null]) {
    const path = join(tempDir(), "old.db");
    legacyDb(path, settings);
    const db = new DatabaseSync(path);
    db.exec("UPDATE sqlite_sequence SET seq = 500 WHERE name = 'signups'"); // rows 3..500 were deleted
    db.close();
    const store = new Store(path);
    store.addSignups(42, [p("id:9", "c@x.de")], 6000, 6000);
    assert.equal(store.list("", 1)[0].id, 501);
    store.close();
  }
});
