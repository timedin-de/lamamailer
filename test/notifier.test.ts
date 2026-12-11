import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Store } from "../src/core/store.ts";
import { Settings } from "../src/core/settings.ts";
import { Notifier } from "../src/mail/notifier.ts";
import type { Mailer, OutgoingMail } from "../src/mail/mailer.ts";
import { tempDir } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

function setup(adminEmail = "admin@x.de") {
  const settings = new Settings(new Store(join(tempDir(), "t.db")));
  settings.update({ adminEmail });
  const sent: OutgoingMail[] = [];
  const mailer: Mailer & { error: Error | null } = {
    error: null,
    async send(m) {
      if (this.error) throw this.error;
      sent.push(m);
    },
  };
  const clock = { now: T0 };
  const notifier = new Notifier({
    settings,
    getMailer: () => mailer,
    now: () => clock.now,
  });
  return { settings, sent, mailer, clock, notifier };
}

const notice = (key = "mail") => ({
  key,
  subject: "Versand\r\nBcc: evil@x.de fehlgeschlagen",
  text: "Mail an <a@x.de> ging nicht.\nGrund: 550",
});

test("sends the notice to the admin address, subject on one line, text escaped in the HTML part", async () => {
  const t = setup();
  assert.equal(await t.notifier.notify(notice()), true);
  const [m] = t.sent;
  assert.equal(m.to, "admin@x.de");
  assert.equal(m.subject, "lamamailer: Versand Bcc: evil@x.de fehlgeschlagen");
  assert.equal(m.text, "Mail an <a@x.de> ging nicht.\nGrund: 550");
  assert.match(m.html, /Mail an &lt;a@x\.de&gt; ging nicht\.<br>Grund: 550/);
});

test("without an admin address nothing is sent", async () => {
  const t = setup("");
  assert.equal(await t.notifier.notify(notice()), false);
  assert.equal(t.sent.length, 0);
});

test("at most one notice per key and hour; other keys are independent", async () => {
  const t = setup();
  assert.equal(await t.notifier.notify(notice("mail")), true);
  assert.equal(await t.notifier.notify(notice("mail")), false);
  assert.equal(await t.notifier.notify(notice("poll:42")), true);
  t.clock.now = T0 + HOUR - 1;
  assert.equal(await t.notifier.notify(notice("mail")), false);
  t.clock.now = T0 + HOUR;
  assert.equal(await t.notifier.notify(notice("mail")), true);
  assert.equal(t.sent.length, 3);
});

test("a failing notice is logged, never thrown", async (ctx) => {
  const t = setup();
  const log = ctx.mock.method(console, "error", () => {});
  t.mailer.error = new Error("SMTP down");
  assert.equal(await t.notifier.notify(notice()), false);
  assert.match(String(log.mock.calls[0].arguments.join(" ")), /SMTP down/);
});
