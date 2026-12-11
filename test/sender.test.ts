import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Store, type NewSignup } from "../src/core/store.ts";
import {
  Settings,
  newForm,
  type FormConfig,
  type SettingsData,
} from "../src/core/settings.ts";
import { Sender, backoffMs } from "../src/mail/sender.ts";
import type { Mailer, OutgoingMail } from "../src/mail/mailer.ts";
import type { Notice } from "../src/mail/notifier.ts";
import { tempDir } from "./helpers.ts";

const T0 = 1_800_000_000_000;

class FakeMailer implements Mailer {
  sent: OutgoingMail[] = [];
  failures: (Error | null)[] = [];
  calls = 0;
  onSend = () => {}; // e.g. advance the fake clock to simulate a slow SMTP server
  async send(mail: OutgoingMail): Promise<void> {
    this.onSend();
    const failure = this.failures[this.calls++];
    if (failure) throw failure;
    this.sent.push(mail);
  }
}

const P = 1;

function setup(
  patch: Partial<SettingsData> = {},
  formPatch: Partial<FormConfig> = {},
) {
  const store = new Store(join(tempDir(), "t.db"));
  const settings = new Settings(store);
  settings.update({
    apiKey: "k",
    smtpHost: "h",
    fromEmail: "a@b.de",
    maxAttempts: 3,
    perAddressCap: 0,
    ...patch,
  });
  settings.addForm({
    ...newForm(P, "Form", [], { emailVar: "V76" }),
    enabled: true,
    ...formPatch,
  });
  const mailer = new FakeMailer();
  const clock = { now: T0 };
  const notices: Notice[] = [];
  const sender = new Sender({
    store,
    settings,
    getMailer: () => mailer,
    notify: (n) => notices.push(n),
    now: () => clock.now,
  });
  const add = (
    key: string,
    email: string,
    name = "Anna Müller",
    extra: Partial<NewSignup> = {},
    pollId = P,
  ) =>
    store.addSignups(
      pollId,
      [
        {
          key,
          email,
          name,
          status: "pending",
          fields: {
            firstName: "Anna",
            lastName: "Müller",
            answers: [{ label: "Zimmer", value: "Doppel" }],
            fields: { V60: "Doppel" },
          },
          ...extra,
        },
      ],
      T0,
      T0,
    );
  const status = (key: string) =>
    store.list("", 100).find((r) => r.key === key)!;
  return { store, settings, mailer, clock, sender, add, status, notices };
}

test("idle when the queue is empty or the form is paused", async () => {
  const t = setup();
  assert.equal(await t.sender.sendNext(), false);
  t.add("id:1", "a@x.de");
  t.settings.updateForm(P, { enabled: false });
  assert.equal(await t.sender.sendNext(), false);
  assert.equal(t.status("id:1").status, "pending");
});

test("sends the rendered mail with sender, recipient and answers table, then marks sent", async () => {
  const t = setup({
    fromName: "Event Team",
    replyTo: "help@x.de",
    siteUrl: "https://x.de",
  });
  t.settings.updateTemplate(1, {
    subject: "Hallo {first_name}", // the form uses the default template
    body: "<p>{name}</p>{answers}",
  });
  t.add("id:1", "anna@x.de");
  assert.equal(await t.sender.sendNext(), true);
  const [m] = t.mailer.sent;
  assert.equal(m.to, "anna@x.de");
  assert.equal(m.toName, "Anna Müller");
  assert.equal(m.subject, "Hallo Anna");
  assert.match(m.html, /<p>Anna Müller<\/p>.*Zimmer.*Doppel/s);
  assert.match(m.text, /Zimmer: Doppel/);
  assert.equal(t.status("id:1").status, "sent");
});

test("failures are retried with backoff and finally marked failed", async () => {
  const t = setup();
  t.mailer.failures = [
    new Error("451"),
    new Error("451"),
    new Error("550 no such user"),
  ];
  t.add("id:1", "a@x.de");
  await t.sender.sendNext();
  assert.equal(t.status("id:1").status, "pending");
  assert.equal(t.status("id:1").nextTryAt, T0 + 30_000);
  assert.equal(await t.sender.sendNext(), false); // not due yet
  t.clock.now = T0 + 30_000;
  await t.sender.sendNext();
  assert.equal(t.status("id:1").nextTryAt, T0 + 30_000 + 60_000);
  t.clock.now = T0 + 600_000;
  await t.sender.sendNext();
  assert.equal(t.status("id:1").status, "failed");
  assert.equal(t.status("id:1").error, "550 no such user");
  assert.equal(t.mailer.calls, 3);
});

test("a transient failure followed by success ends as sent", async () => {
  const t = setup();
  t.mailer.failures = [new Error("timeout")];
  t.add("id:1", "a@x.de");
  await t.sender.sendNext();
  t.clock.now += 60_000;
  await t.sender.sendNext();
  assert.deepEqual(
    [t.status("id:1").status, t.status("id:1").attempts],
    ["sent", 2],
  );
});

test("a failure pauses the whole queue so a rate limit can recover", async () => {
  const t = setup({ maxAttempts: 10 });
  t.mailer.failures = [
    new Error("421 rate limit"),
    new Error("421 rate limit"),
  ];
  ["id:1", "id:2", "id:3"].forEach((k) => t.add(k, `${k.slice(3)}@x.de`));
  await t.sender.sendNext(); // id:1 fails
  assert.equal(await t.sender.sendNext(), false); // id:2 is due but the queue is paused
  assert.equal(t.mailer.calls, 1);
  t.clock.now = T0 + 30_000;
  await t.sender.sendNext(); // id:1 is due again and fails again
  assert.equal(t.mailer.calls, 2);
  t.clock.now = T0 + 30_000 + 59_999; // second consecutive failure doubles the pause
  assert.equal(await t.sender.sendNext(), false);
  t.clock.now = T0 + 30_000 + 60_000;
  await t.sender.sendNext(); // success resets the pause
  await t.sender.sendNext();
  await t.sender.sendNext();
  assert.equal(t.mailer.sent.length, 3);
});

test("the pause and the retry start when a slow send fails, not when it started", async () => {
  const t = setup();
  t.mailer.failures = [new Error("timeout")];
  t.mailer.onSend = () => (t.clock.now += 45_000); // longer than the first pause
  t.add("id:1", "a@x.de");
  t.add("id:2", "b@x.de");
  await t.sender.sendNext();
  assert.equal(t.status("id:1").nextTryAt, T0 + 45_000 + 30_000);
  t.mailer.onSend = () => {};
  assert.equal(await t.sender.sendNext(), false); // still paused right after the failure
  assert.equal(t.mailer.calls, 1);
});

test("per-address cap skips excess mails to one address only", async () => {
  const t = setup({ perAddressCap: 2 });
  ["id:1", "id:2", "id:3"].forEach((k) => t.add(k, "a@x.de"));
  t.add("id:4", "b@x.de");
  for (let i = 0; i < 4; i++) await t.sender.sendNext();
  assert.equal(t.mailer.sent.length, 3);
  assert.equal(t.status("id:3").status, "skipped");
  assert.match(t.status("id:3").error, /2/);
});

test("a form with a chosen template uses it, the others the default; a paused form's rows wait", async () => {
  const t = setup();
  t.settings.updateTemplate(1, { subject: "Sommer {first_name}" });
  const ws = t.settings.addTemplate("Workshop", "Workshop {first_name}", "");
  t.settings.addForm({
    ...newForm(2, "Workshop", [], { emailVar: "V76" }),
    templateId: ws,
    enabled: true,
  });
  t.add("id:1", "a@x.de", "Anna Müller", {}, 2);
  t.add("id:1", "b@x.de", "Anna Müller", {}, P);
  await t.sender.sendNext();
  await t.sender.sendNext();
  assert.deepEqual(
    t.mailer.sent.map((m) => [m.to, m.subject]),
    [
      ["a@x.de", "Workshop Anna"],
      ["b@x.de", "Sommer Anna"],
    ],
  );

  t.settings.updateForm(2, { enabled: false });
  t.add("id:2", "c@x.de", "C", {}, 2);
  t.add("id:2", "d@x.de", "D", {}, P);
  await t.sender.sendNext();
  assert.equal(await t.sender.sendNext(), false);
  assert.deepEqual(
    t.mailer.sent.map((m) => m.to),
    ["a@x.de", "b@x.de", "d@x.de"],
  );
});

test("the admin is notified when a mail failed its second try, not the first", async () => {
  const t = setup({ maxAttempts: 5 });
  t.mailer.failures = [new Error("451 busy"), new Error("550 no such user")];
  t.add("id:1", "a@x.de");
  await t.sender.sendNext();
  assert.equal(t.notices.length, 0);
  t.clock.now += 60_000;
  await t.sender.sendNext();
  assert.equal(t.notices.length, 1);
  const [n] = t.notices;
  assert.equal(n.key, "mail");
  assert.match(n.subject, /nicht gesendet/);
  assert.match(n.text, /a@x\.de/);
  assert.match(n.text, /Form/); // the form's name
  assert.match(n.text, /550 no such user/);
  assert.match(n.text, /2 von 5/);
  t.clock.now += 120_000;
  await t.sender.sendNext(); // third try succeeds: no further notice
  assert.equal(t.notices.length, 1);
});

test("with one try per mail, its failure notifies right away", async () => {
  const t = setup({ maxAttempts: 1 });
  t.mailer.failures = [new Error("550 no such user")];
  t.add("id:1", "a@x.de");
  await t.sender.sendNext();
  assert.equal(t.status("id:1").status, "failed");
  assert.equal(t.notices.length, 1);
});

test("backoff doubles from 30s and caps at 30 minutes", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 20].map(backoffMs),
    [30_000, 60_000, 120_000, 240_000, 1_800_000],
  );
});
