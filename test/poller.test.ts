import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Store, formKey } from "../src/core/store.ts";
import { Settings, newForm } from "../src/core/settings.ts";
import {
  Poller,
  pollWaitMs,
  type ResultsSource,
} from "../src/lamapoll/poller.ts";
import type { CsvRow, LamaQuestion } from "../src/core/types.ts";
import type { ResultsOptions } from "../src/lamapoll/client.ts";
import type { Notice } from "../src/mail/notifier.ts";
import { tempDir } from "./helpers.ts";

const T0 = Date.UTC(2026, 9, 7, 12, 0, 0); // 2026-10-07 12:00 UTC
const P = 42;

const questions: LamaQuestion[] = [
  {
    id: 1,
    type: "INPUT",
    question: { de: "Vorname" },
    groups: [{ inputType: "SINGLELINE", varnames: ["V2"] }],
  },
  {
    id: 2,
    type: "INPUT",
    question: { de: "Nachname" },
    groups: [{ inputType: "SINGLELINE", varnames: ["V3"] }],
  },
  {
    id: 3,
    type: "INPUT",
    question: { de: "E-Mail" },
    groups: [{ inputType: "SINGLELINE", varnames: ["V76"] }],
  },
  {
    id: 4,
    type: "CHOICE",
    question: { de: "Zimmer" },
    groups: [
      {
        varnames: ["V60"],
        codes: ["1", "2"],
        labels: [{ de: "Einzel" }, { de: "Doppel" }],
      },
    ],
  },
];

const row = (id: string, email: string, extra: CsvRow = {}): CsvRow => ({
  vID: id,
  vCOMPLETED: "1",
  V2: "Anna",
  V3: "Müller",
  V76: email,
  V60: "2",
  ...extra,
});

const form = (pollId: number, enabled = true, sendExisting = false) => ({
  ...newForm(pollId, `Umfrage ${pollId}`, questions, {
    emailVar: "V76",
    firstNameVar: "V2",
    lastNameVar: "V3",
  }),
  enabled,
  sendExisting,
});

function setup(
  opts: {
    enabled?: boolean;
    sendExisting?: boolean;
    dateFromFormat?: "date" | "datetime";
  } = {},
) {
  const store = new Store(join(tempDir(), "t.db"));
  const settings = new Settings(store);
  settings.update({
    apiKey: "k",
    smtpHost: "h",
    fromEmail: "a@b.de",
    dateFromFormat: opts.dateFromFormat ?? "date",
  });
  settings.addForm(form(P, opts.enabled ?? true, opts.sendExisting ?? false));
  const calls: { pollId: number; opts: ResultsOptions }[] = [];
  const state = {
    rows: [] as CsvRow[],
    error: null as Error | null,
    now: T0,
    byPoll: {} as Record<number, CsvRow[]>, // rows of other polls
    failPoll: 0, // this poll fails
  };
  const source: ResultsSource = {
    async legacyResults(pollId, o) {
      calls.push({ pollId, opts: o });
      if (state.error || state.failPoll === pollId)
        throw state.error ?? new Error(`poll ${pollId} down`);
      return state.byPoll[pollId] ?? state.rows;
    },
  };
  const notices: Notice[] = [];
  const poller = new Poller({
    store,
    settings,
    createSource: () => source,
    notify: (n) => notices.push(n),
    now: () => state.now,
  });
  return { store, settings, poller, calls, state, notices };
}

test("does nothing while paused or not fully configured", async () => {
  const off = setup({ enabled: false });
  assert.equal((await off.poller.pollForm(P)).status, "idle");
  assert.deepEqual(await off.poller.pollOnce(), []);
  assert.equal(off.calls.length, 0);

  const incomplete = setup();
  incomplete.settings.updateForm(P, { emailVar: "" });
  assert.equal((await incomplete.poller.pollForm(P)).status, "idle");
  assert.equal((await incomplete.poller.pollForm(99)).status, "idle"); // unknown form
  assert.equal(incomplete.calls.length, 0);
});

test("first poll fetches everything and does not mail signups that already exist", async () => {
  const t = setup();
  t.state.rows = [row("1", "a@x.de"), row("2", "b@x.de")];
  const res = await t.poller.pollForm(P);
  assert.equal(res.status, "ok");
  assert.equal(t.calls[0].opts.dateFrom, undefined);
  assert.deepEqual(
    t.store.list("", 10).map((r) => [r.pollId, r.status]),
    [
      [P, "skipped"],
      [P, "skipped"],
    ],
  );
});

test("sendExisting queues signups found at the first poll", async () => {
  const t = setup({ sendExisting: true });
  t.state.rows = [row("1", "a@x.de")];
  await t.poller.pollForm(P);
  assert.equal(t.store.list("", 10)[0].status, "pending");
});

test("later polls send a date-only dateFrom a day before the watermark", async () => {
  const t = setup();
  await t.poller.pollForm(P); // first (empty) poll sets the watermark = T0
  t.state.now = T0 + 60_000;
  t.state.rows = [row("1", "a@x.de")];
  await t.poller.pollForm(P);
  assert.equal(t.calls[1].opts.dateFrom, "2026-10-06");
  assert.equal(t.calls[1].opts.lang, "de");
  assert.equal(t.store.list("", 10)[0].status, "pending");
  assert.equal(t.store.watermark(P), T0 + 60_000);
});

test("datetime format sends an ISO timestamp minus the overlap", async () => {
  const t = setup({ dateFromFormat: "datetime" });
  await t.poller.pollForm(P);
  t.state.now = T0 + 60_000;
  await t.poller.pollForm(P);
  assert.equal(
    t.calls[1].opts.dateFrom,
    new Date(T0 - 5 * 60_000).toISOString(),
  );
});

test("queued signups carry decoded answers, name parts and fields for the mail", async () => {
  const t = setup();
  await t.poller.pollForm(P);
  t.state.now += 1000;
  t.state.rows = [row("7", "anna@x.de")];
  await t.poller.pollForm(P);
  const s = t.store.list("", 1)[0];
  assert.equal(s.key, "id:7");
  assert.equal(s.email, "anna@x.de");
  assert.equal(s.name, "Anna Müller");
  assert.equal(s.fields.firstName, "Anna");
  assert.equal(s.fields.fields?.V60, "Doppel");
  assert.deepEqual(
    s.fields.answers?.map((a) => a.label),
    ["Vorname", "Nachname", "E-Mail", "Zimmer"],
  );
});

test("overlap rows are not queued twice; the same address with a new id is a new signup", async () => {
  const t = setup();
  await t.poller.pollForm(P);
  t.state.now += 1000;
  t.state.rows = [row("1", "a@x.de")];
  await t.poller.pollForm(P);
  t.state.now += 1000;
  t.state.rows = [row("1", "a@x.de"), row("2", "a@x.de")];
  await t.poller.pollForm(P);
  assert.equal(t.store.list("", 10).length, 2);
});

test("invalid email is recorded as failed; rows without id or not completed are ignored", async () => {
  const t = setup();
  await t.poller.pollForm(P);
  t.state.now += 1000;
  t.state.rows = [
    row("1", "nope"),
    row("2", ""),
    row("3", "ok@x.de", { vCOMPLETED: "0" }),
    { ...row("4", "z@x.de"), vID: "" },
  ];
  await t.poller.pollForm(P);
  const rows = t.store.list("", 10);
  assert.deepEqual(
    rows.map((r) => [r.key, r.status]),
    [
      ["id:2", "failed"],
      ["id:1", "failed"],
    ],
  );
  assert.match(rows[0].error, /E-Mail/);
});

test("a failed fetch keeps the watermark and records the error for the dashboard", async () => {
  const t = setup();
  await t.poller.pollForm(P);
  t.state.now += 1000;
  t.state.error = new Error("lamapoll down");
  const res = await t.poller.pollForm(P);
  assert.equal(res.status, "error");
  assert.equal(t.store.watermark(P), T0);
  const last = JSON.parse(t.store.getKv(formKey("last_poll", P))!);
  assert.equal(last.ok, false);
  assert.match(last.error, /lamapoll down/);
  t.state.error = null;
  await t.poller.pollForm(P);
  assert.equal(JSON.parse(t.store.getKv(formKey("last_poll", P))!).ok, true);
});

test("poll wait doubles per consecutive failure, capped at 5 minutes, never below the interval", () => {
  assert.deepEqual(
    [0, 1, 2, 4, 50].map((f) => pollWaitMs(20_000, f)),
    [20_000, 40_000, 80_000, 300_000, 300_000],
  );
  assert.equal(pollWaitMs(600_000, 3), 600_000);
});

test("a result that arrives after the form was removed is thrown away", async () => {
  const t = setup();
  const source: ResultsSource = {
    async legacyResults() {
      t.settings.removeForm(P); // admin removes the form while the request is running
      return [row("1", "a@x.de")];
    },
  };
  const poller = new Poller({
    store: t.store,
    settings: t.settings,
    createSource: () => source,
    now: () => t.state.now,
  });
  assert.equal((await poller.pollForm(P)).status, "idle");
  assert.deepEqual(t.store.list("", 10), []);
  assert.deepEqual(
    [t.store.watermark(P), t.store.firstRunDone(P)],
    [null, false],
  );
});

/** A ResultsSource whose answer for one poll is held back until release() is called. */
function holdPoll(t: ReturnType<typeof setup>, held: number) {
  let release!: (rows: CsvRow[]) => void;
  const pending = new Promise<CsvRow[]>((r) => (release = r));
  const calls: number[] = [];
  const source: ResultsSource = {
    async legacyResults(pollId) {
      calls.push(pollId);
      return pollId === held ? pending : (t.state.byPoll[pollId] ?? []);
    },
  };
  const poller = new Poller({
    store: t.store,
    settings: t.settings,
    createSource: () => source,
    now: () => t.state.now,
  });
  return { poller, calls, release };
}

const tick = () => new Promise((r) => setImmediate(r));

test("a form re-added and started while its old request runs does not take the old result", async () => {
  const t = setup({ sendExisting: true });
  await t.poller.pollForm(P); // first run done: the old form would queue everything
  const h = holdPoll(t, P);
  const res = h.poller.pollForm(P);
  await tick();
  t.settings.removeForm(P);
  t.settings.addForm(form(P, false, false)); // new form: do NOT mail existing signups
  t.settings.updateForm(P, { enabled: true });
  h.release([row("1", "a@x.de")]);
  assert.equal((await res).status, "idle");
  assert.deepEqual(t.store.list("", 10), []);
  assert.equal(t.store.firstRunDone(P), false);
  t.state.rows = [row("1", "a@x.de")];
  await t.poller.pollForm(P); // the new form's own first poll skips the existing signup
  assert.equal(t.store.list("", 10)[0].status, "skipped");
});

test("pausing and resuming while a request runs drops its result; an untouched form keeps it", async () => {
  const t = setup();
  const h = holdPoll(t, P);
  const res = h.poller.pollForm(P);
  await tick();
  t.settings.updateForm(P, { enabled: false });
  t.settings.updateForm(P, { enabled: true });
  h.release([row("1", "a@x.de")]);
  assert.equal((await res).status, "idle");
  assert.equal(t.store.watermark(P), null);

  const h2 = holdPoll(t, P);
  const ok = h2.poller.pollForm(P);
  t.settings.updateForm(P, { templateId: null }); // other changes do not matter
  h2.release([row("1", "a@x.de")]);
  assert.equal((await ok).status, "ok");
});

test("a slow form does not hold up the others, and is never polled twice at once", async () => {
  const t = setup();
  t.settings.addForm(form(43));
  t.state.byPoll = { 43: [row("1", "b@x.de")] };
  const interval = t.settings.get().pollIntervalSec * 1000;
  const h = holdPoll(t, P);

  const first = h.poller.pollDue();
  await tick();
  assert.deepEqual(h.calls, [P, 43]);
  assert.equal(t.store.list("", 10, 0, 43).length, 1); // 43 is done while 42 still waits

  t.state.now += interval; // both due again, but 42 is still running
  const second = await h.poller.pollDue();
  assert.deepEqual(
    second.map((r) => r.pollId),
    [43],
  );
  assert.deepEqual(h.calls, [P, 43, 43]);

  h.release([]);
  assert.deepEqual(
    (await first).map((r) => [r.pollId, r.status]),
    [
      [P, "ok"],
      [43, "ok"],
    ],
  );
});

test("pollOnce polls every started form and files its rows under that form", async () => {
  const t = setup({ sendExisting: true });
  t.settings.addForm(form(43, true, true));
  t.settings.addForm(form(44, false)); // not started
  t.state.byPoll = { 42: [row("1", "a@x.de")], 43: [row("2", "b@x.de")] };
  await t.poller.pollOnce();
  assert.deepEqual(
    t.calls.map((c) => c.pollId),
    [42, 43],
  );
  assert.deepEqual(
    t.store.list("", 10).map((r) => [r.pollId, r.email]),
    [
      [43, "b@x.de"],
      [42, "a@x.de"],
    ],
  );
});

test("a failing form backs off alone; the others keep their interval", async () => {
  const t = setup();
  t.settings.addForm(form(43));
  t.state.failPoll = 43;
  const interval = t.settings.get().pollIntervalSec * 1000;

  const first = await t.poller.pollDue();
  assert.deepEqual(
    first.map((r) => [r.pollId, r.status]),
    [
      [42, "ok"],
      [43, "error"],
    ],
  );
  assert.deepEqual(await t.poller.pollDue(), []); // nobody is due yet

  t.state.now += interval; // 42 is due again, 43 waits twice as long
  assert.deepEqual(
    (await t.poller.pollDue()).map((r) => r.pollId),
    [42],
  );
  t.state.now += interval;
  t.state.failPoll = 0;
  assert.deepEqual(
    (await t.poller.pollDue()).map((r) => [r.pollId, r.status]),
    [
      [42, "ok"],
      [43, "ok"],
    ],
  );
  assert.ok(t.poller.nextDueMs() > t.state.now);
});

test("pausing and resuming, or removing and re-adding, a form clears its backoff", async () => {
  for (const restart of [
    (t: ReturnType<typeof setup>) => {
      t.settings.updateForm(P, { enabled: false });
      t.settings.updateForm(P, { enabled: true });
    },
    (t: ReturnType<typeof setup>) => {
      t.settings.removeForm(P);
      t.settings.addForm(form(P));
    },
  ]) {
    const t = setup();
    t.state.failPoll = P;
    for (let i = 0; i < 5; i++) {
      t.state.now = Math.max(t.state.now, t.poller.nextDueMs());
      assert.equal((await t.poller.pollDue())[0].status, "error");
    }
    assert.ok(t.poller.nextDueMs() > t.state.now); // backing off
    t.state.failPoll = 0; // the admin fixed the problem ...
    restart(t); // ... and restarted the form
    assert.deepEqual(
      (await t.poller.pollDue()).map((r) => [r.pollId, r.status]),
      [[P, "ok"]],
    );
  }
});

test("the admin is notified once when a form failed twice in a row", async () => {
  const t = setup();
  t.state.failPoll = P;
  const failTimes = async (n: number) => {
    for (let i = 0; i < n; i++) {
      t.state.now = Math.max(t.state.now, t.poller.nextDueMs());
      await t.poller.pollDue();
    }
  };
  await failTimes(1);
  assert.equal(t.notices.length, 0);
  await failTimes(1);
  assert.equal(t.notices.length, 1);
  const [n] = t.notices;
  assert.equal(n.key, `poll:${P}`);
  assert.match(n.subject, /Umfrage 42/);
  assert.match(n.text, /poll 42 down/);
  await failTimes(3); // still the same outage
  assert.equal(t.notices.length, 1);

  t.state.failPoll = 0; // recovers, then fails twice again: a new outage
  await failTimes(1);
  t.state.failPoll = P;
  await failTimes(2);
  assert.equal(t.notices.length, 2);
});

test("pollOnce does not start a second request for a form that is being polled", async () => {
  const t = setup();
  t.settings.addForm(form(43));
  const h = holdPoll(t, P);
  const due = h.poller.pollDue();
  await tick();
  const once = h.poller.pollOnce();
  await tick();
  assert.deepEqual(h.calls, [P, 43, 43]);
  h.release([]);
  assert.deepEqual(
    (await once).map((r) => [r.pollId, r.status]),
    [
      [P, "ok"],
      [43, "ok"],
    ],
  );
  await due;
});
