import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Store } from "../src/core/store.ts";
import {
  Settings,
  DEFAULTS,
  mailTemplateOf,
  maskSecrets,
  newForm,
} from "../src/core/settings.ts";
import { DEFAULT_BODY, DEFAULT_SUBJECT } from "../src/mail/template.ts";
import { tempDir } from "./helpers.ts";

function open() {
  const path = join(tempDir(), "t.db");
  return { path, store: new Store(path) };
}

/** A database whose settings were saved by an older version; reopening it runs the migrations. */
function openWithSaved(settings: object) {
  const { path, store } = open();
  store.setKv("settings", JSON.stringify(settings));
  store.close();
  return { path, store: new Store(path) };
}

test("returns defaults on a fresh database", () => {
  const s = new Settings(open().store).get();
  assert.deepEqual(s, DEFAULTS);
  assert.deepEqual(s.forms, []);
  assert.equal(s.smtpPort, 587);
  assert.equal(s.pollIntervalSec, 20);
});

test("update merges, persists across reopen, and keeps other values", () => {
  const { path, store } = open();
  const settings = new Settings(store);
  settings.update({ apiKey: "secret" });
  settings.update({ smtpHost: "smtp.example.org" });
  store.close();
  const again = new Settings(new Store(path)).get();
  assert.equal(again.apiKey, "secret");
  assert.equal(again.smtpHost, "smtp.example.org");
  assert.equal(again.smtpPort, 587);
});

test("a fresh install has one default template; a new form starts paused and uses the default", () => {
  const settings = new Settings(open().store);
  const s = settings.get();
  assert.deepEqual(s.templates, [
    { id: 1, name: "Standard", subject: DEFAULT_SUBJECT, body: DEFAULT_BODY },
  ]);
  assert.equal(s.defaultTemplateId, 1);
  const f = newForm(42, "Sommertreffen", []);
  assert.deepEqual(
    [f.pollId, f.title, f.enabled, f.sendExisting, f.templateId],
    [42, "Sommertreffen", false, false, null],
  );
  assert.equal(mailTemplateOf(s, f).id, 1);
});

test("templates: add, edit, pick per form, change the default, remove", () => {
  const settings = new Settings(open().store);
  const workshop = settings.addTemplate("Workshop", "WS", "<p>ws</p>");
  assert.equal(workshop, 2);
  settings.updateTemplate(2, { subject: "WS {name}" });
  settings.addForm(newForm(42, "A", []));
  settings.addForm({ ...newForm(43, "B", []), templateId: 2 });
  const text = (id: number) =>
    mailTemplateOf(settings.get(), settings.form(id)!).subject;
  assert.deepEqual([text(42), text(43)], [DEFAULT_SUBJECT, "WS {name}"]);

  settings.setDefaultTemplate(2); // forms without their own choice follow the default
  assert.deepEqual([text(42), text(43)], ["WS {name}", "WS {name}"]);
  assert.throws(() => settings.removeTemplate(2), /Standard/); // the default cannot be removed

  settings.setDefaultTemplate(1);
  settings.removeTemplate(2); // forms that used it fall back to the default
  assert.equal(settings.form(43)!.templateId, null);
  assert.deepEqual(
    settings.get().templates.map((t) => t.id),
    [1],
  );
  assert.equal(settings.addTemplate("Neu", "s", "b"), 3); // ids are never reused
});

test("forms are added, updated and removed by poll id", () => {
  const settings = new Settings(open().store);
  settings.addForm(newForm(42, "A", []));
  settings.addForm(newForm(43, "B", []));
  assert.throws(() => settings.addForm(newForm(42, "again", [])));
  settings.updateForm(43, { emailVar: "V1", enabled: true });
  assert.equal(settings.form(43)?.emailVar, "V1");
  assert.equal(settings.form(42)?.emailVar, "");
  assert.deepEqual(
    settings.activeForms().map((f) => f.pollId),
    [],
  ); // not ready: global settings missing
  settings.update({ apiKey: "k", smtpHost: "h", fromEmail: "a@b.de" });
  assert.deepEqual(
    settings.activeForms().map((f) => f.pollId),
    [43],
  );
  const gen = settings.form(43)!.gen;
  settings.updateForm(43, { enabled: true }); // already started (double click): same generation
  assert.equal(settings.form(43)!.gen, gen);
  settings.updateForm(43, { enabled: false });
  assert.notEqual(settings.form(43)!.gen, gen);
  settings.removeForm(43);
  assert.equal(settings.form(43), undefined);
  assert.deepEqual(
    settings.get().forms.map((f) => f.pollId),
    [42],
  );
});

test("readiness checks tell what is still missing, globally and per form", () => {
  const settings = new Settings(open().store);
  assert.deepEqual(settings.missing(), [
    "LamaPoll API-Schlüssel",
    "Formular",
    "SMTP-Server",
    "Absender-Adresse",
  ]);
  settings.update({ apiKey: "k", smtpHost: "h", fromEmail: "a@b.de" });
  settings.addForm(newForm(42, "A", []));
  assert.deepEqual(settings.missing(), []);
  assert.deepEqual(settings.formMissing(settings.form(42)!), ["E-Mail-Feld"]);
  assert.equal(settings.isReady(settings.form(42)!), false);
  settings.updateForm(42, { emailVar: "V76" });
  assert.deepEqual(settings.formMissing(settings.form(42)!), []);
  assert.equal(settings.isReady(settings.form(42)!), true);
  settings.update({ smtpHost: "" });
  assert.equal(settings.isReady(settings.form(42)!), false); // global settings missing
});

test("1.1 settings with one poll become one form with the saved fields and state; the text becomes the default template", () => {
  const { path, store } = openWithSaved({
    apiKey: "k",
    pollId: 42,
    pollTitle: "Sommertreffen",
    emailVar: "V76",
    firstNameVar: "V2",
    lastNameVar: "",
    questions: [{ id: 1, type: "INPUT" }],
    subject: "Hallo",
    body: "<p>x</p>",
    enabled: true,
    sendExisting: true,
    smtpHost: "h",
  });
  const s = new Settings(store).get();
  assert.deepEqual(s.forms, [
    {
      pollId: 42,
      title: "Sommertreffen",
      emailVar: "V76",
      firstNameVar: "V2",
      lastNameVar: "",
      questions: [{ id: 1, type: "INPUT" }],
      templateId: null,
      enabled: true,
      sendExisting: true,
      gen: 0,
    },
  ]);
  assert.deepEqual(s.templates, [
    { id: 1, name: "Standard", subject: "Hallo", body: "<p>x</p>" },
  ]);
  assert.equal(s.defaultTemplateId, 1);
  assert.equal(s.smtpHost, "h");
  for (const old of ["pollId", "pollTitle", "emailVar", "subject", "enabled"])
    assert.equal(old in s, false, old);
  store.close();
  // migrated once and saved
  const raw = JSON.parse(new Store(path).getKv("settings")!);
  assert.equal(raw.forms.length, 1);
  assert.equal("pollId" in raw, false);
});

test("forms saved without a generation get distinct fresh ones, saved once", () => {
  const { gen: _a, ...a } = newForm(1, "A", []);
  const { gen: _b, ...b } = newForm(2, "B", []);
  const { path, store } = openWithSaved({
    forms: [{ ...a, enabled: true }, b],
    nextFormGen: 5,
  });
  const settings = new Settings(store);
  const s = settings.get();
  assert.deepEqual(
    s.forms.map((f) => f.gen),
    [5, 6],
  );
  assert.equal(s.nextFormGen, 7);
  assert.equal(settings.isCurrent(s.forms[0]), true);
  store.close();
  const raw = JSON.parse(new Store(path).getKv("settings")!);
  assert.deepEqual(
    raw.forms.map((f: { gen: number }) => f.gen),
    [5, 6],
  );
});

test("1.1 settings without a poll have no forms", () => {
  const { store } = openWithSaved({ apiKey: "k", pollId: null, subject: "x" });
  const s = new Settings(store).get();
  assert.deepEqual(s.forms, []);
  assert.equal(s.apiKey, "k");
  assert.equal(s.templates[0].subject, "x"); // a text written before choosing a poll is kept
});

test("maskSecrets hides api key and smtp password for display", () => {
  const masked = maskSecrets({
    ...DEFAULTS,
    apiKey: "abcdef123456",
    smtpPassword: "pw",
  });
  assert.equal(masked.apiKey, "••••3456");
  assert.equal(masked.smtpPassword, "••••");
  assert.equal(maskSecrets(DEFAULTS).apiKey, "");
});
