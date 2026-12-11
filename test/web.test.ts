import assert from "node:assert/strict";
import { test } from "node:test";
import { newForm } from "../src/core/settings.ts";
import { formKey, type NewSignup } from "../src/core/store.ts";
import {
  Browser,
  PASSWORD,
  QUESTIONS,
  SETUP_TOKEN,
  startApp,
} from "./web-helpers.ts";

// ---------- first-run setup, login, sessions ----------

test("before setup every page redirects to /setup; setup needs the code from the server log", async () => {
  const t = await startApp({ setup: false });
  assert.equal((await t.browser.get("/")).location, "/setup");
  assert.equal((await t.browser.get("/login")).location, "/setup");
  assert.equal((await t.browser.get("/setup")).status, 200);

  const wrongCode = await t.browser.post("/setup", {
    token: "nope",
    password: PASSWORD,
    password2: PASSWORD,
  });
  assert.equal(wrongCode.status, 403);
  assert.match(wrongCode.html, /Falscher Setup-Code/);
  const short = await t.browser.post("/setup", {
    token: SETUP_TOKEN,
    password: "short",
    password2: "short",
  });
  assert.equal(short.status, 422);
  assert.match(short.html, /mindestens 8 Zeichen/);
  const mismatch = await t.browser.post("/setup", {
    token: SETUP_TOKEN,
    password: PASSWORD,
    password2: PASSWORD + "x",
  });
  assert.equal(mismatch.status, 422);

  const ok = await t.browser.post("/setup", {
    token: SETUP_TOKEN,
    password: PASSWORD,
    password2: PASSWORD,
  });
  assert.equal(ok.status, 303);
  assert.equal(ok.location, "/");
  assert.equal((await t.browser.get("/")).status, 200); // logged in right away
  assert.equal(
    (
      await new Browser(t.base).post("/setup", {
        token: SETUP_TOKEN,
        password: "another-password",
        password2: "another-password",
      })
    ).status,
    404,
  ); // setup is one-time
});

test("protected pages redirect to the login; wrong password is refused; right one sets a hardened cookie", async () => {
  const t = await startApp();
  const anon = new Browser(t.base);
  for (const path of ["/", "/settings", "/forms", "/templates", "/account"])
    assert.equal((await anon.get(path)).location, "/login");
  assert.equal((await anon.post("/forms/42/pause")).location, "/login");

  const bad = await anon.post("/login", { password: "wrong" });
  assert.equal(bad.status, 401);
  assert.match(bad.html, /Falsches Passwort/);
  assert.equal(bad.setCookie, "");

  const ok = await anon.post("/login", { password: PASSWORD });
  assert.equal(ok.status, 303);
  assert.match(ok.setCookie, /HttpOnly/i);
  assert.match(ok.setCookie, /SameSite=Strict/i);
  assert.equal((await anon.get("/")).status, 200);
});

test("the stylesheet is a separate file, reachable before setup and without a session", async () => {
  const t = await startApp({ setup: false });
  const css = await t.browser.get("/static/style.css");
  assert.equal(css.status, 200);
  assert.match(css.res.headers.get("content-type") ?? "", /text\/css/);
  assert.match(css.html, /\.card\s*\{/);
  const page = await t.browser.get("/setup");
  assert.match(
    page.html,
    /<link rel="stylesheet" href="\/static\/style\.css"\s*\/?>/,
  );
  assert.doesNotMatch(page.html, /<style>/);
  assert.equal((await t.browser.get("/static/nope.css")).status, 404);
});

test("logout and expiry end the session", async () => {
  const t = await startApp();
  await t.browser.post("/logout");
  assert.equal((await t.browser.get("/")).location, "/login");

  await t.browser.post("/login", { password: PASSWORD });
  assert.equal((await t.browser.get("/")).status, 200);
  t.clock.now += 13 * 3600_000;
  assert.equal((await t.browser.get("/")).location, "/login");
});

test("cross-site POSTs are refused", async () => {
  const t = await startApp();
  configure(t);
  const activate = "/forms/42/activate";
  assert.equal(
    (await t.browser.post(activate, {}, { "sec-fetch-site": "cross-site" }))
      .status,
    403,
  );
  assert.equal(
    (await t.browser.post(activate, {}, { origin: "https://evil.example" }))
      .status,
    403,
  );
  assert.equal(t.settings.form(42)!.enabled, false);
});

// ---------- login by an auth proxy (AUTH_HEADER) ----------

const PROXY = { "x-forwarded-user": "anna@example.org" };

test("auth header mode: the proxy's user header replaces setup, login and password", async () => {
  const t = await startApp({ authHeader: "X-Forwarded-User" });

  // No header (request bypassed the proxy) or an empty one: refused, no way to log in here.
  const noUser: Record<string, string>[] = [{}, { "x-forwarded-user": "  " }];
  for (const headers of noUser) {
    const page = await t.browser.get("/", headers);
    assert.equal(page.status, 401);
    assert.match(page.html, /Anmelde-Proxy/);
  }
  assert.equal((await t.browser.post("/login", { password: "x" })).status, 401);

  // With the header: straight in, no setup code, no admin password, no session cookie.
  const home = await t.browser.get("/", PROXY);
  assert.equal(home.status, 200);
  assert.equal(home.setCookie, "");
  assert.equal(t.store.getKv("admin_hash"), null);
  assert.match(home.html, /anna@example\.org/);
  assert.doesNotMatch(home.html, /action="\/logout"/);
  assert.doesNotMatch(home.html, /href="\/account"/);
  for (const path of ["/setup", "/login", "/account"])
    assert.equal((await t.browser.get(path, PROXY)).status, 404);

  // Changes work, and the same-site check still applies.
  configure(t);
  assert.equal(
    (await t.browser.post("/forms/42/activate", {}, PROXY)).status,
    303,
  );
  assert.equal(
    (
      await t.browser.post(
        "/forms/42/pause",
        {},
        { ...PROXY, origin: "https://evil.example" },
      )
    ).status,
    403,
  );
});

test("auth header mode: the user name is escaped", async () => {
  const t = await startApp({ authHeader: "X-Forwarded-User" });
  const page = await t.browser.get("/", { "x-forwarded-user": "<b>x</b>" });
  assert.equal(page.status, 200);
  assert.match(page.html, /&lt;b&gt;x&lt;\/b&gt;/);
});

test("auth header mode: any valid header name is accepted, others refused", async () => {
  const t = await startApp({ authHeader: "X_Remote_User" });
  assert.equal(
    (await t.browser.get("/", { x_remote_user: "anna" })).status,
    200,
  );
  for (const bad of ["X Remote", "X:User", "Ä-User"])
    await assert.rejects(
      startApp({ authHeader: bad }),
      /kein gültiger Header-Name/,
    );
});

test("auth header mode: a sign-out link is shown only when a logout URL is set", async () => {
  const without = await startApp({ authHeader: "X-Forwarded-User" });
  assert.doesNotMatch((await without.browser.get("/", PROXY)).html, /Abmelden/);

  const t = await startApp({
    authHeader: "X-Forwarded-User",
    authLogoutUrl: "/oauth2/sign_out",
  });
  assert.match(
    (await t.browser.get("/", PROXY)).html,
    /<a href="\/oauth2\/sign_out"[^>]*>Abmelden<\/a>/,
  );
});

test("without auth header mode the header is ignored", async () => {
  const t = await startApp();
  assert.equal((await new Browser(t.base).get("/", PROXY)).location, "/login");
});

// ---------- guided LamaPoll setup: key -> poll -> email field ----------

test("settings: an invalid API key is rejected and not saved", async () => {
  const t = await startApp();
  t.api.failKey = true;
  const res = await t.browser.post("/settings/lamapoll/key", {
    apiKey: "bad-key",
  });
  assert.equal(res.status, 422);
  assert.match(res.html, /API-Schlüssel ungültig/);
  assert.equal(t.settings.get().apiKey, "");
});

test("key on the settings page -> poll list on the forms page -> adding forms loads questions and preselects the e-mail field", async () => {
  const t = await startApp();
  assert.match((await t.browser.get("/forms")).html, /API-Schlüssel/); // no key yet: points to the settings
  const saved = await t.browser.post("/settings/lamapoll/key", {
    apiKey: "sekret-key-9876",
  });
  assert.equal(saved.status, 303);
  assert.equal(t.settings.get().apiKey, "sekret-key-9876");

  const settingsPage = await t.browser.get("/settings");
  assert.doesNotMatch(settingsPage.html, /sekret-key-9876/); // never shown again, only masked
  assert.match(settingsPage.html, /••••9876/);
  assert.doesNotMatch(settingsPage.html, /Sommertreffen 2026/); // forms live on their own page

  const page = await t.browser.get("/forms");
  assert.match(page.html, /Sommertreffen 2026/);
  assert.match(page.html, /Workshop/);
  assert.doesNotMatch(page.html, /Öffentlicher Titel/); // the poll's name is shown, never its title

  assert.equal((await t.browser.post("/forms", { pollId: "42" })).status, 303);
  const f = t.settings.form(42)!;
  assert.deepEqual(
    [f.title, f.questions.length, f.enabled],
    ["Sommertreffen 2026", 5, false],
  );
  assert.deepEqual(
    [f.emailVar, f.firstNameVar, f.lastNameVar],
    ["V76", "V2", "V3"], // guessed from the question texts
  );

  await t.browser.post("/forms", { pollId: "43" });
  assert.deepEqual(
    t.settings.get().forms.map((x) => x.pollId),
    [42, 43],
  );
  assert.equal((await t.browser.post("/forms", { pollId: "42" })).status, 422); // already added
  assert.equal((await t.browser.post("/forms", { pollId: "999" })).status, 422); // not in the list

  // Double click: the first request adds the form while the second still loads the questions.
  t.settings.removeForm(43);
  t.api.listQuestions = async () => {
    if (!t.settings.form(43))
      t.settings.addForm(newForm(43, "Workshop", QUESTIONS));
    return QUESTIONS;
  };
  const twice = await t.browser.post("/forms", { pollId: "43" });
  assert.equal(twice.status, 422);
  assert.match(twice.html, /schon hinzugefügt/);

  const fields = await t.browser.get("/forms");
  // questions by their text, without the technical variable names
  assert.match(fields.html, /<option value="V76" selected>E-Mail<\/option>/);
  assert.match(fields.html, /<option value="V71">Handynummer<\/option>/);
  assert.doesNotMatch(fields.html, />[^<]*V76[^<]*</);
  assert.doesNotMatch(fields.html, /Zimmer/); // choice questions are not text fields

  // a form without a chosen e-mail question does not pretend one is chosen
  t.settings.updateForm(43, { emailVar: "" });
  assert.match(
    (await t.browser.get("/forms")).html,
    /<option value="" selected>— bitte wählen —<\/option>/,
  );
});

test("forms: field pickers group the questions by page", async () => {
  const t = await startApp();
  await t.browser.post("/settings/lamapoll/key", { apiKey: "k" });
  const input = (id: number, text: string, v: string, page: number) => ({
    id,
    type: "INPUT",
    question: { de: text },
    pagePosition: page,
    position: 0,
    groups: [{ inputType: "SINGLELINE", varnames: [v] }],
  });
  t.api.listQuestions = async () => [
    input(1, "E-Mail", "V1", 0),
    input(2, "Vorname", "V2", 0),
    input(3, "Vorname", "V3", 2), // same text on another page: the group tells them apart
  ];
  await t.browser.post("/forms", { pollId: "42" });

  const html = (await t.browser.get("/forms")).html.replace(/\s+/g, " ");
  assert.match(
    html,
    /<select name="emailVar" required> <optgroup label="Seite 1"> <option value="V1" selected>E-Mail<\/option> <option value="V2">Vorname<\/option> <\/optgroup> <optgroup label="Seite 3"> <option value="V3">Vorname<\/option> <\/optgroup> <\/select>/,
  );
  // the "not used" choice stays outside the groups
  assert.match(
    html,
    /<select name="lastNameVar"> <option value="" selected>— nicht verwenden —<\/option> <optgroup label="Seite 1">/,
  );
});

test("forms: a saved field that is no longer a choice is not silently replaced by the first one", async () => {
  const t = await startApp();
  await t.browser.post("/settings/lamapoll/key", { apiKey: "k" });
  await t.browser.post("/forms", { pollId: "42" });
  t.settings.updateForm(42, {
    emailVar: "V99",
    firstNameVar: "",
    lastNameVar: "V98",
  });

  const html = (await t.browser.get("/forms")).html.replace(/\s+/g, " ");
  // E-mail: an empty, selected placeholder that names the old field, so the required select makes the admin choose
  assert.match(
    html,
    /<select name="emailVar" required> <option value="" selected>— bitte neu wählen \(bisher V99, nicht mehr in der Umfrage\) —<\/option>/,
  );
  // Name: "not used" is selected and says why
  assert.match(
    html,
    /<select name="lastNameVar"> <option value="" selected>— nicht verwenden \(bisher V98, nicht mehr in der Umfrage\) —<\/option>/,
  );
  assert.doesNotMatch(html, /<option value="V\d+" selected>/);
});

test("forms: fields and mail template are saved together per form; unknown values are refused", async () => {
  const t = await startApp();
  await t.browser.post("/settings/lamapoll/key", { apiKey: "k" });
  await t.browser.post("/forms", { pollId: "42" });
  await t.browser.post("/forms", { pollId: "43" });
  const tpl = t.settings.addTemplate("Workshop-Text", "s", "b");
  const save = (id: number, form: Record<string, string>) =>
    t.browser.post(`/forms/${id}`, {
      emailVar: "V76",
      firstNameVar: "",
      lastNameVar: "",
      templateId: "",
      ...form,
    });

  const ok = await save(42, {
    emailVar: "V71",
    lastNameVar: "V3",
    templateId: String(tpl),
  });
  assert.equal(ok.status, 303);
  const f = t.settings.form(42)!;
  assert.deepEqual(
    [f.emailVar, f.firstNameVar, f.lastNameVar, f.templateId],
    ["V71", "", "V3", tpl],
  );
  assert.equal(t.settings.form(43)!.emailVar, "V76"); // the other form is untouched
  await save(42, { emailVar: "V71" });
  assert.equal(t.settings.form(42)!.templateId, null); // "" = the default text

  assert.equal((await save(42, { emailVar: "V60" })).status, 422);
  assert.equal((await save(42, { emailVar: "" })).status, 422);
  assert.equal((await save(42, { templateId: "99" })).status, 422);
  assert.equal(t.settings.form(42)!.emailVar, "V71");
  assert.equal((await save(99, {})).status, 404);
});

test("forms: reloading questions refreshes one form's cache", async () => {
  const t = await startApp();
  await t.browser.post("/settings/lamapoll/key", { apiKey: "k" });
  await t.browser.post("/forms", { pollId: "42" });
  t.settings.updateForm(42, { questions: [] });
  assert.equal((await t.browser.post("/forms/42/refresh")).status, 303);
  assert.equal(t.settings.form(42)!.questions.length, 5);

  // Removed and re-added while the old request waits: its answer must not touch the new form.
  const newQuestions = [
    {
      id: 9,
      type: "INPUT",
      question: { de: "E-Mail" },
      groups: [{ inputType: "SINGLELINE", varnames: ["V99"] }],
    },
  ] as typeof QUESTIONS;
  t.api.listQuestions = async () => {
    t.settings.removeForm(42);
    t.settings.addForm(newForm(42, "neu", newQuestions, { emailVar: "V99" }));
    return QUESTIONS;
  };
  assert.equal((await t.browser.post("/forms/42/refresh")).status, 303);
  const f = t.settings.form(42)!;
  assert.deepEqual([f.questions, f.emailVar], [newQuestions, "V99"]);
});

test("forms: a reload clears fields the poll no longer has, but still names them until saved", async () => {
  const t = await startApp();
  await t.browser.post("/settings/lamapoll/key", { apiKey: "k" });
  await t.browser.post("/forms", { pollId: "42" });
  t.settings.updateForm(42, { emailVar: "V76", lastNameVar: "V3" });
  t.api.listQuestions = async () => QUESTIONS.slice(0, 1); // only V2 is left

  assert.equal((await t.browser.post("/forms/42/refresh")).status, 303);
  const f = t.settings.form(42)!;
  // Cleared, so the form counts as unconfigured and cannot be started
  assert.deepEqual([f.emailVar, f.lastNameVar], ["", ""]);
  assert.deepEqual(t.settings.formMissing(f), ["E-Mail-Feld"]);
  const html = (await t.browser.get("/forms")).html.replace(/\s+/g, " ");
  assert.match(
    html,
    /<select name="emailVar" required> <option value="" selected>— bitte neu wählen \(bisher V76, nicht mehr in der Umfrage\) —<\/option>/,
  );
  assert.match(
    html,
    /<select name="lastNameVar"> <option value="" selected>— nicht verwenden \(bisher V3, nicht mehr in der Umfrage\) —<\/option>/,
  );

  // A second reload keeps the hint; saving the fields drops it.
  assert.equal((await t.browser.post("/forms/42/refresh")).status, 303);
  assert.match((await t.browser.get("/forms")).html, /bisher V76/);
  await t.browser.post("/forms/42", {
    emailVar: "V2",
    firstNameVar: "",
    lastNameVar: "",
    templateId: "",
  });
  assert.doesNotMatch((await t.browser.get("/forms")).html, /bisher/);
});

test("forms: every select is tied to its label (nested in it)", async () => {
  const t = await startApp();
  await t.browser.post("/settings/lamapoll/key", { apiKey: "k" });
  await t.browser.post("/forms", { pollId: "42" });
  const html = (await t.browser.get("/forms")).html;
  const parts = html.split("<select");
  assert.equal(parts.length - 1, 5); // e-mail, first name, last name, template, add
  for (const before of parts.slice(0, -1))
    assert.ok(before.lastIndexOf("<label") > before.lastIndexOf("</label>"));
});

test("settings: advanced options are validated", async () => {
  const t = await startApp();
  assert.equal(
    (
      await t.browser.post("/settings/advanced", {
        baseUrl: "https://app.lamapoll.de/api/v2/",
        lang: "de",
        dateFromFormat: "datetime",
        pollIntervalSec: "30",
      })
    ).status,
    303,
  );
  const s = t.settings.get();
  assert.deepEqual(
    [s.baseUrl, s.dateFromFormat, s.pollIntervalSec],
    ["https://app.lamapoll.de/api/v2", "datetime", 30],
  );
  assert.equal(
    (
      await t.browser.post("/settings/advanced", {
        baseUrl: "ftp://x",
        lang: "de",
        dateFromFormat: "date",
        pollIntervalSec: "30",
      })
    ).status,
    422,
  );
  assert.equal(
    (
      await t.browser.post("/settings/advanced", {
        baseUrl: "https://x.de",
        lang: "de",
        dateFromFormat: "date",
        pollIntervalSec: "1",
      })
    ).status,
    422,
  );
});

// ---------- SMTP and sending rules ----------

const smtp = {
  smtpHost: "smtp.example.org",
  smtpPort: "465",
  smtpSecurity: "tls",
  smtpUser: "user",
  smtpPassword: "pw1",
  fromEmail: "events@example.org",
  fromName: "Event Team",
  replyTo: "",
};

test("settings start with an overview of what is set up", async () => {
  const t = await startApp();
  const before = (await t.browser.get("/settings")).html;
  assert.match(
    before,
    /LamaPoll[^<]*<\/[^>]+>\s*<span\s+class="badge bad"\s*>\s*Nicht verbunden/,
  );
  assert.match(
    before,
    /E-Mail-Versand[^<]*<\/[^>]+>\s*<span\s+class="badge bad"\s*>\s*Nicht eingerichtet/,
  );
  await t.browser.post("/settings/lamapoll/key", { apiKey: "k" });
  await t.browser.post("/settings/smtp", smtp);
  const after = (await t.browser.get("/settings")).html;
  assert.match(after, /<span\s+class="badge ok"\s*>\s*Verbunden/);
  assert.match(after, /<span\s+class="badge ok"\s*>\s*Eingerichtet/);
});

test("smtp: saves settings; an empty password keeps the old one; the page never shows it", async () => {
  const t = await startApp();
  assert.equal((await t.browser.post("/settings/smtp", smtp)).status, 303);
  assert.deepEqual(
    [
      t.settings.get().smtpHost,
      t.settings.get().smtpPort,
      t.settings.get().smtpSecurity,
      t.settings.get().smtpPassword,
    ],
    ["smtp.example.org", 465, "tls", "pw1"],
  );
  await t.browser.post("/settings/smtp", {
    ...smtp,
    smtpPassword: "",
    fromName: "Neu",
  });
  assert.equal(t.settings.get().smtpPassword, "pw1");
  assert.equal(t.settings.get().fromName, "Neu");
  assert.doesNotMatch((await t.browser.get("/settings")).html, /pw1/);
});

test("smtp: invalid input is refused", async () => {
  const t = await startApp();
  assert.equal(
    (await t.browser.post("/settings/smtp", { ...smtp, smtpPort: "abc" }))
      .status,
    422,
  );
  assert.equal(
    (await t.browser.post("/settings/smtp", { ...smtp, smtpSecurity: "rot13" }))
      .status,
    422,
  );
  assert.equal(
    (await t.browser.post("/settings/smtp", { ...smtp, fromEmail: "nope" }))
      .status,
    422,
  );
  assert.equal(t.settings.get().smtpHost, "");
});

test("smtp: connection test reports success and failure", async () => {
  const t = await startApp();
  await t.browser.post("/settings/smtp", smtp);
  assert.match(
    (await t.browser.post("/settings/smtp/verify")).html,
    /Verbindung erfolgreich/,
  );
  t.mailer.verifyError = new Error("535 Authentication failed");
  const failed = await t.browser.post("/settings/smtp/verify");
  assert.equal(failed.status, 502);
  assert.match(failed.html, /535 Authentication failed/);
});

test("sending rules are validated and saved", async () => {
  const t = await startApp();
  assert.equal(
    (
      await t.browser.post("/settings/sending", {
        ratePerSec: "2",
        maxAttempts: "4",
        perAddressCap: "0",
        siteUrl: "https://example.org",
      })
    ).status,
    303,
  );
  const s = t.settings.get();
  assert.deepEqual(
    [s.ratePerSec, s.maxAttempts, s.perAddressCap, s.siteUrl, s.adminEmail],
    [2, 4, 0, "https://example.org", ""],
  );
  await t.browser.post("/settings/sending", {
    ratePerSec: "2",
    maxAttempts: "4",
    perAddressCap: "0",
    siteUrl: "",
    adminEmail: "admin@example.org",
  });
  assert.equal(t.settings.get().adminEmail, "admin@example.org");
  assert.match(
    (await t.browser.get("/settings")).html,
    /name="adminEmail"[^>]*value="admin@example.org"/,
  );
  assert.equal(
    (
      await t.browser.post("/settings/sending", {
        ratePerSec: "2",
        maxAttempts: "4",
        perAddressCap: "0",
        siteUrl: "",
        adminEmail: "kein-adresse",
      })
    ).status,
    422,
  );
  assert.equal(
    (
      await t.browser.post("/settings/sending", {
        ratePerSec: "0",
        maxAttempts: "4",
        perAddressCap: "0",
        siteUrl: "",
      })
    ).status,
    422,
  );
});

// ---------- dashboard: activation, queue ----------

/** Global settings plus two forms (42 "Sommertreffen 2026", 43 "Workshop"), both ready and not started. */
function configure(t: Awaited<ReturnType<typeof startApp>>) {
  t.settings.update({ apiKey: "k", smtpHost: "h", fromEmail: "a@b.de" });
  for (const [id, title] of [
    [42, "Sommertreffen 2026"],
    [43, "Workshop"],
  ] as const)
    t.settings.addForm(newForm(id, title, QUESTIONS, { emailVar: "V76" }));
}

const signup = (key: string, email: string, extra: Partial<NewSignup> = {}) =>
  ({
    key,
    email,
    name: "",
    fields: {},
    status: "pending",
    ...extra,
  }) as NewSignup;

test("dashboard tells what is missing before a form can start", async () => {
  const t = await startApp();
  const page = await t.browser.get("/");
  assert.match(page.html, /Grundeinrichtung/); // admin part: points to the settings
  assert.match(page.html, /LamaPoll API-Schlüssel/);
  assert.match(page.html, /Noch kein Formular/); // and invites to add the first form

  t.settings.update({ apiKey: "k", smtpHost: "h", fromEmail: "a@b.de" });
  const onlyForm = (await t.browser.get("/")).html;
  assert.match(onlyForm, /Noch kein Formular/);
  assert.match(onlyForm, /href="\/forms"/); // forms are added there, not on the settings page
  assert.doesNotMatch(onlyForm, /Grundeinrichtung/); // nothing left to do on the settings page

  configure(t);
  t.settings.updateForm(42, { emailVar: "" });
  assert.match(
    (await t.browser.get("/")).html,
    /in welcher Frage die E-Mail-Adresse steht/,
  );
  assert.equal(
    (await t.browser.post("/forms/42/activate", { sendExisting: "0" })).status,
    422,
  ); // cannot start yet
  assert.equal(t.settings.form(42)!.enabled, false);
});

test("each form is started on its own and asked what to do with signups that already exist", async () => {
  const t = await startApp();
  configure(t);
  const ready = await t.browser.get("/");
  assert.equal(ready.html.match(/Bereit zum Start/g)?.length, 2);
  assert.match(ready.html, /Nur neue Anmeldungen bestätigen/);

  assert.equal(
    (await t.browser.post("/forms/42/activate", { sendExisting: "1" })).status,
    303,
  );
  const [a, b] = [t.settings.form(42)!, t.settings.form(43)!];
  assert.deepEqual([a.enabled, a.sendExisting, b.enabled], [true, true, false]);
  const dash = (await t.browser.get("/")).html;
  assert.match(dash, /Aktiv/);
  assert.equal(dash.match(/Bereit zum Start/g)?.length, 1);
  assert.equal(
    (await t.browser.post("/forms/99/activate", { sendExisting: "0" })).status,
    404,
  );
});

test("pause and resume one form", async () => {
  const t = await startApp();
  configure(t);
  await t.browser.post("/forms/42/activate", { sendExisting: "0" });
  await t.browser.post("/forms/43/activate", { sendExisting: "0" });
  await t.browser.post("/forms/42/pause");
  assert.deepEqual(
    [t.settings.form(42)!.enabled, t.settings.form(43)!.enabled],
    [false, true],
  );
  assert.match((await t.browser.get("/")).html, /Pausiert/);
  await t.browser.post("/forms/42/resume");
  assert.equal(t.settings.form(42)!.enabled, true);
});

test("a started form that lost its e-mail field can still be paused", async () => {
  const t = await startApp();
  configure(t);
  await t.browser.post("/forms/42/activate", { sendExisting: "0" });
  t.settings.updateForm(42, { emailVar: "" }); // e.g. after "Fragen neu laden"
  const dash = (await t.browser.get("/")).html;
  assert.match(dash, /action="\/forms\/42\/pause"/);
  assert.match(dash, /nicht mehr fertig eingerichtet/);
  assert.match(dash, /in welcher Frage die E-Mail-Adresse steht/);
  assert.equal((await t.browser.post("/forms/42/pause")).status, 303);
  assert.equal(t.settings.form(42)!.enabled, false);
});

test("forms page: an account without polls is not an error", async () => {
  const t = await startApp();
  t.settings.update({ apiKey: "k" });
  t.api.polls = [];
  const page = (await t.browser.get("/forms")).html;
  assert.doesNotMatch(page, /konnten nicht von LamaPoll geladen werden/);
  assert.match(page, /noch keine Umfrage/);
  t.api.failKey = true;
  const failed = (await t.browser.get("/forms")).html;
  assert.match(failed, /konnten nicht von LamaPoll geladen werden/);
  assert.match(failed, /API-Schlüssel ungültig/);
});

test("removing a form needs a confirmation and deletes only that form's data", async () => {
  const t = await startApp();
  configure(t);
  for (const id of [42, 43]) {
    await t.browser.post(`/forms/${id}/activate`, { sendExisting: "1" });
    t.store.addSignups(
      id,
      [signup("id:1", `${id}@x.de`)],
      t.clock.now,
      t.clock.now,
    );
  }

  assert.equal((await t.browser.post("/forms/43/remove")).status, 422); // not confirmed
  assert.equal(t.store.list("", 10).length, 2);

  assert.equal(
    (await t.browser.post("/forms/43/remove", { confirm: "1" })).status,
    303,
  );
  assert.equal(t.settings.form(43), undefined);
  assert.deepEqual(
    t.store.list("", 10).map((r) => r.pollId),
    [42],
  );
  assert.deepEqual(
    [t.store.watermark(43), t.store.getKv(formKey("activated", 43))],
    [null, null],
  );
  assert.equal(t.settings.form(42)!.enabled, true);

  // adding it again starts from scratch: the "existing signups" question is asked again
  await t.browser.post("/forms", { pollId: "43" });
  assert.match((await t.browser.get("/")).html, /Bereit zum Start/);
});

test("dashboard shows each form's last poll, counts and queue rows (escaped), filterable by form", async () => {
  const t = await startApp();
  configure(t);
  t.settings.updateForm(42, { enabled: true }); // the last poll is shown for started forms
  t.store.setKv(
    formKey("last_poll", 42),
    JSON.stringify({
      at: t.clock.now,
      ok: false,
      error: "LamaPoll nicht erreichbar",
    }),
  );
  t.store.addSignups(
    43,
    [signup("id:1", "workshop@example.org")],
    t.clock.now,
    t.clock.now,
  );
  t.store.addSignups(
    42,
    [
      signup("id:1", "anna@example.org", { name: "Anna" }),
      signup("id:2", "<script>x</script>@example.org", {
        status: "failed",
        error: "550 5.1.1 Recipient address rejected",
      }),
    ],
    t.clock.now,
    t.clock.now,
  );
  const page = await t.browser.get("/");
  assert.match(page.html, /hat nicht geklappt/); // plain words first ...
  assert.match(page.html, /LamaPoll nicht erreichbar/); // ... the technical detail behind it
  assert.match(page.html, /anna@example\.org/);
  assert.match(page.html, /workshop@example\.org/);
  assert.doesNotMatch(page.html, /<script>x/);
  // statuses and reasons in plain German, the raw SMTP answer only as detail
  assert.match(page.html, /Fehlgeschlagen \(1\)/);
  assert.match(page.html, /Wartet auf Versand/);
  assert.match(page.html, /Empfänger-Server hat die Mail abgelehnt/);
  assert.match(page.html, /550 5\.1\.1 Recipient address rejected/);
  assert.doesNotMatch(page.html, />\s*(failed|pending)\s*</);

  const one = (await t.browser.get("/?form=43")).html;
  assert.match(one, /workshop@example\.org/);
  assert.doesNotMatch(one, /anna@example\.org/);
});

test("dashboard pages through the queue, 50 rows per page, keeping the filters", async () => {
  const t = await startApp();
  configure(t);
  t.store.addSignups(
    42,
    Array.from({ length: 120 }, (_, i) => ({
      key: `id:${i + 1}`,
      email: `u${i + 1}@x.de`,
      name: "",
      fields: {},
      status: i % 2 ? ("pending" as const) : ("skipped" as const),
    })),
    t.clock.now,
    t.clock.now,
  );
  const first = (await t.browser.get("/")).html;
  assert.match(first, /u120@x\.de/);
  assert.match(first, /u71@x\.de/);
  assert.doesNotMatch(first, /u70@x\.de/);
  assert.match(first, /Seite 1 von 3/);
  assert.match(first, /href="\/\?page(=|&#x3D;)2"/);

  const last = (await t.browser.get("/?page=3")).html;
  assert.match(last, /u20@x\.de/);
  assert.match(last, /u1@x\.de/);
  assert.doesNotMatch(last, /u21@x\.de/);
  assert.match(last, /href="\/\?page(=|&#x3D;)2"/);

  // out-of-range or garbage page numbers land on a valid page
  assert.match((await t.browser.get("/?page=99")).html, /Seite 3 von 3/);
  assert.match((await t.browser.get("/?page=abc")).html, /Seite 1 von 3/);

  const filtered = (await t.browser.get("/?status=pending&page=2")).html;
  assert.match(filtered, /Seite 2 von 2/);
  assert.match(
    filtered,
    /href="\/\?status(=|&#x3D;)pending&amp;page(=|&#x3D;)1"/,
  );
  assert.match(filtered, /u2@x\.de/);
  assert.doesNotMatch(filtered, /u3@x\.de/); // odd ids are skipped

  const byForm = (await t.browser.get("/?form=42&page=2")).html;
  assert.match(byForm, /Seite 2 von 3/);
  assert.match(byForm, /href="\/\?form(=|&#x3D;)42&amp;page(=|&#x3D;)3"/);
});

test("one page of rows shows no pager", async () => {
  const t = await startApp();
  configure(t);
  t.store.addSignups(42, [signup("id:1", "a@x.de")], t.clock.now, t.clock.now);
  assert.doesNotMatch((await t.browser.get("/")).html, /Seite \d+ von/);
});

test('stuck "sending" rows are flagged and can be confirmed or retried; sent rows cannot be requeued', async () => {
  const t = await startApp();
  configure(t);
  t.store.addSignups(
    42,
    [signup("id:1", "a@x.de"), signup("id:2", "b@x.de")],
    t.clock.now,
    t.clock.now,
  );
  const stuck = t.store.claim(t.clock.now, [42])!;
  const sent = t.store.claim(t.clock.now, [42])!;
  t.store.markSent(sent.id, t.clock.now);

  assert.doesNotMatch((await t.browser.get("/")).html, /Ist angekommen/);
  t.clock.now += 10 * 60_000;
  const stale = (await t.browser.get("/")).html;
  assert.match(stale, /Unklar/);
  assert.match(stale, /Ist angekommen/); // = confirm
  assert.match(stale, /Nochmal senden/); // = retry

  // "Nur diese zeigen" lists the stuck row, not a send that is running right now
  t.store.addSignups(42, [signup("id:3", "c@x.de")], t.clock.now, t.clock.now);
  t.store.claim(t.clock.now, [42]);
  assert.match(stale, /href="\/\?status(=|&#x3D;)stale"/);
  const only = (await t.browser.get("/?status=stale")).html;
  assert.match(only, /a@x\.de/);
  assert.doesNotMatch(only, /c@x\.de/);
  assert.doesNotMatch(only, /b@x\.de/);

  await t.browser.post(`/retry/${sent.id}`);
  assert.equal(t.store.list("sent", 5).length, 1);
  await t.browser.post(`/confirm/${stuck.id}`);
  assert.equal(t.store.list("sent", 5).length, 2);
  assert.equal((await t.browser.post("/retry/abc")).status, 400);
});

// ---------- mail templates ----------

const template = (t: Awaited<ReturnType<typeof startApp>>, id: number) =>
  t.settings.get().templates.find((x) => x.id === id);

test("templates page: default template with placeholder help and its users; saving persists", async () => {
  const t = await startApp();
  configure(t);
  const page = await t.browser.get("/templates");
  assert.match(page.html, /Deine Anmeldung ist eingegangen/);
  assert.match(
    page.html,
    /data-placeholder="\{answers\}"[^>]*>\s*Alle Antworten</,
  ); // insert buttons with plain names
  assert.match(page.html, /<textarea[^>]*name="body"[^>]*data-editor/); // the visual editor enhances the HTML box
  assert.match(page.html, /Verwendet von: Sommertreffen 2026, Workshop/);
  assert.match(page.html, /<select name="id" data-autosubmit>/); // picking a template opens it
  const old = await t.browser.get("/template"); // 1.1 bookmark
  assert.deepEqual([old.status, old.location], [301, "/templates"]);
  const js = await t.browser.get("/static/app.js"); // compiled from src/web/client/app.ts
  assert.match(js.res.headers.get("content-type") ?? "", /javascript/);
  assert.match(js.html, /data-autosubmit/);
  assert.doesNotMatch(js.html, /HTMLSelectElement/); // types are stripped

  assert.equal(
    (
      await t.browser.post("/templates/1", {
        name: "Allgemein",
        subject: "Hallo {first_name}",
        body: "<p>{name}</p>",
      })
    ).status,
    303,
  );
  assert.deepEqual(template(t, 1), {
    id: 1,
    name: "Allgemein",
    subject: "Hallo {first_name}",
    body: "<p>{name}</p>",
  });
  assert.equal(
    (
      await t.browser.post("/templates/1", {
        name: "x",
        subject: "  ",
        body: "x",
      })
    ).status,
    422,
  );
  assert.equal(template(t, 1)!.subject, "Hallo {first_name}");
  assert.equal(
    (await t.browser.post("/templates/99", { name: "x", subject: "s" })).status,
    404,
  );
});

test("templates are created from the default, picked per form, made default and removed", async () => {
  const t = await startApp();
  configure(t);
  const created = await t.browser.post("/templates", { name: "Workshop-Text" });
  assert.equal(created.location, "/templates?id=2");
  assert.equal(template(t, 2)!.subject, "Deine Anmeldung ist eingegangen"); // starts as a copy
  assert.match(
    (await t.browser.get("/templates?id=2")).html,
    /value="Workshop-Text"/,
  );

  // the forms page picks the template per form (saving is tested with the forms)
  assert.match((await t.browser.get("/forms")).html, /Workshop-Text/);
  t.settings.updateForm(43, { templateId: 2 });

  await t.browser.post("/templates/2/default");
  assert.equal(t.settings.get().defaultTemplateId, 2);
  assert.equal(
    (await t.browser.post("/templates/2/remove", { confirm: "1" })).status,
    422,
  ); // the default cannot be removed
  await t.browser.post("/templates/1/default");
  assert.equal((await t.browser.post("/templates/2/remove")).status, 422); // not confirmed
  assert.equal(
    (await t.browser.post("/templates/2/remove", { confirm: "1" })).status,
    303,
  );
  assert.equal(template(t, 2), undefined);
  assert.equal(t.settings.form(43)!.templateId, null); // back to the default
});

test("preview renders sample data, warns about unknown placeholders and does not save", async () => {
  const t = await startApp();
  const res = await t.browser.post("/templates/preview", {
    id: "1",
    name: "Standard",
    subject: "Hi {name}",
    body: "<p>{signup_type}</p>{answers}",
  });
  assert.equal(res.status, 200);
  assert.match(res.html, /Hi Max Mustermann/);
  assert.match(res.html, /Platzhalter sind unbekannt[^:]*: \{signup_type\}/);
  assert.match(res.html, /Hotelzimmer/);
  assert.equal(template(t, 1)!.subject, "Deine Anmeldung ist eingegangen");
});

test("test mail goes through the configured mailer", async () => {
  const t = await startApp();
  const res = await t.browser.post("/templates/test", {
    subject: "Betreff {name}",
    body: "<p>Body</p>",
    to: "me@example.org",
  });
  assert.equal(res.status, 200);
  assert.match(res.html, /Test-Mail an me@example\.org gesendet/);
  assert.deepEqual(
    [t.mailer.sent[0].to, t.mailer.sent[0].subject],
    ["me@example.org", "Betreff Max Mustermann"],
  );

  assert.equal(
    (
      await t.browser.post("/templates/test", {
        subject: "s",
        body: "b",
        to: "nope",
      })
    ).status,
    400,
  );
  t.mailer.sendError = new Error("relay denied");
  const failed = await t.browser.post("/templates/test", {
    subject: "s",
    body: "b",
    to: "me@example.org",
  });
  assert.equal(failed.status, 502);
  assert.match(failed.html, /relay denied/);
});

// ---------- account ----------

test("changing the password needs the current one and logs out other sessions", async () => {
  const t = await startApp();
  const other = new Browser(t.base);
  await other.post("/login", { password: PASSWORD });

  assert.equal(
    (
      await t.browser.post("/account/password", {
        current: "wrong",
        next: "a-new-password",
        next2: "a-new-password",
      })
    ).status,
    422,
  );
  assert.equal(
    (
      await t.browser.post("/account/password", {
        current: PASSWORD,
        next: "short",
        next2: "short",
      })
    ).status,
    422,
  );
  assert.equal(
    (
      await t.browser.post("/account/password", {
        current: PASSWORD,
        next: "a-new-password",
        next2: "a-new-password",
      })
    ).status,
    303,
  );

  assert.equal((await t.browser.get("/")).status, 200); // this session stays
  assert.equal((await other.get("/")).location, "/login"); // others are gone
  assert.equal(
    (await new Browser(t.base).post("/login", { password: PASSWORD })).status,
    401,
  );
  assert.equal(
    (await new Browser(t.base).post("/login", { password: "a-new-password" }))
      .status,
    303,
  );
});
