// The admin web app: first-run setup, login, guided LamaPoll setup, SMTP, mail template, queue management.
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { fileURLToPath } from "node:url";
import type {
  FormConfig,
  MailTemplate,
  Settings,
  SettingsData,
} from "../core/settings.ts";
import {
  defaultTemplate,
  mailTemplateOf,
  maskSecrets,
  newForm,
} from "../core/settings.ts";
import type { Store } from "../core/store.ts";
import {
  formKey,
  STALE_FILTER,
  STALE_SENDING_MS,
  sumCounts,
} from "../core/store.ts";
import type { FieldChoice, LamaPoll, LamaQuestion } from "../core/types.ts";
import { errorMessage, sleep } from "../core/util.ts";
import { LamaPollClient } from "../lamapoll/client.ts";
import { fieldChoices } from "../lamapoll/questions.ts";
import { createSmtpMailer, type SmtpMailer } from "../mail/mailer.ts";
import { renderMail, SAMPLE_CONTEXT } from "../mail/template.ts";
import { hashPassword, newToken, safeEqual, verifyPassword } from "./auth.ts";
import * as v from "./views.ts";

export interface ApiClient {
  listPolls(): Promise<LamaPoll[]>;
  listQuestions(pollId: number): Promise<LamaQuestion[]>;
}

export interface AppDeps {
  store: Store;
  settings: Settings;
  setupToken?: string; // required on first start to set the admin password; printed to the server log
  /** Login by an auth proxy: the header that carries the user name. Replaces setup, password and sessions. */
  authHeader?: string;
  /** With `authHeader`: where "Abmelden" leads (the proxy's sign-out URL). No link without it. */
  authLogoutUrl?: string;
  now?: () => number;
  failDelayMs?: number; // pause after a wrong password
  createApi?: (s: { baseUrl: string; apiKey: string }) => ApiClient;
  createMailer?: (s: SettingsData) => SmtpMailer;
}

const SESSION_MS = 12 * 3600_000;
const COOKIE = "sid";
const ADMIN_KEY = "admin_hash";
const PAGE_SIZE = 50; // queue rows per dashboard page

const validEmail = (s: string): boolean =>
  /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s);
const text = (req: Request, name: string): string =>
  String(req.body?.[name] ?? "").trim();

/** Parses an integer form value; returns null if it is not a whole number in [min, max]. */
function int(raw: string, min: number, max: number): number | null {
  if (!/^-?\d+$/.test(raw)) return null;
  const n = Number(raw);
  return n >= min && n <= max ? n : null;
}
/** A positive id from the URL or a form field; null if it is none. */
const idOf = (raw: unknown): number | null =>
  int(String(raw ?? ""), 1, Number.MAX_SAFE_INTEGER);

export function createApp(deps: AppDeps) {
  const { store, settings } = deps;
  const now = deps.now ?? Date.now;
  const setupToken = deps.setupToken ?? newToken(8);
  const authHeader = deps.authHeader?.trim() || undefined;
  const authLogoutUrl = deps.authLogoutUrl?.trim() || undefined;
  // RFC 9110 token characters
  if (authHeader && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(authHeader))
    throw new Error(`AUTH_HEADER ist kein gültiger Header-Name: ${authHeader}`);
  const failDelayMs = deps.failDelayMs ?? 1000;
  const createApi =
    deps.createApi ??
    ((s) => new LamaPollClient({ baseUrl: s.baseUrl, apiKey: s.apiKey }));
  const createMailer = deps.createMailer ?? createSmtpMailer;

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback"); // behind Caddy: req.secure follows X-Forwarded-Proto
  app.use(express.urlencoded({ extended: false, limit: "2mb" }));

  // Stylesheet: public, so it is served before the setup and login checks.
  app.use(
    "/static",
    express.static(fileURLToPath(new URL("./static/", import.meta.url)), {
      index: false,
    }),
    (_req: Request, res: Response) => void res.status(404).send("Not found"),
  );

  const html = (res: Response, status: number, view: v.View) =>
    res
      .status(status)
      .type("html")
      .send(
        v.page(view, {
          proxyUser: res.locals.proxyUser,
          logoutUrl: res.locals.proxyUser ? authLogoutUrl : undefined,
        }),
      );

  // ---------- security: same-site only, session cookie ----------

  // Refuses state-changing requests that were triggered from another site. Together with the
  // SameSite=Strict cookie this blocks CSRF without tokens in every form.
  app.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      if (req.headers["sec-fetch-site"] === "cross-site")
        return void res.status(403).send("cross-site request refused");
      const origin = req.headers.origin;
      if (origin) {
        let host = "";
        try {
          host = new URL(origin).host;
        } catch {
          /* invalid origin header */
        }
        if (host !== req.headers.host)
          return void res.status(403).send("cross-origin request refused");
      }
    }
    next();
  });

  const cookieOf = (req: Request): string | undefined => {
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const [k, ...rest] = part.trim().split("=");
      if (k === COOKIE) return rest.join("=");
    }
    return undefined;
  };

  const startSession = (req: Request, res: Response): void => {
    const token = newToken();
    store.createSession(token, now() + SESSION_MS);
    res.cookie(COOKIE, token, {
      httpOnly: true,
      sameSite: "strict",
      secure: req.secure,
      path: "/",
      maxAge: SESSION_MS,
    });
  };

  const hasAdmin = (): boolean => store.getKv(ADMIN_KEY) !== null;

  const auth = (req: Request, res: Response, next: NextFunction): void => {
    const token = cookieOf(req);
    if (token && store.sessionValid(token, now())) return next();
    res.redirect(303, "/login");
  };

  if (authHeader) proxyLogin(authHeader);
  else passwordLogin();

  // ---------- login by an auth proxy ----------

  // The proxy has logged the user in and passes the name in `header`. There is no setup, password, session or
  // logout here. Safe only if the app cannot be reached except through that proxy (HOST, firewall).
  function proxyLogin(header: string): void {
    app.use((req, res, next) => {
      const user = (req.get(header) ?? "").trim();
      if (!user) return void html(res, 401, v.noProxyUserPage());
      res.locals.proxyUser = user;
      next();
    });
    app.use(
      ["/setup", "/login", "/logout", "/account"],
      (_req: Request, res: Response) => void res.status(404).send("Not found"),
    );
  }

  // ---------- setup / login / logout ----------

  function passwordLogin(): void {
    // Until an admin password exists, only /setup is reachable; afterwards /setup is gone.
    app.use((req, res, next) => {
      if (!hasAdmin())
        return req.path === "/setup"
          ? next()
          : void res.redirect(303, "/setup");
      if (req.path === "/setup") return void res.status(404).send("Not found");
      next();
    });

    app.get("/setup", (_req, res) => html(res, 200, v.setupPage()));

    app.post("/setup", (req, res) => {
      if (!safeEqual(text(req, "token"), setupToken))
        return html(res, 403, v.setupPage("Falscher Setup-Code."));
      const pw = String(req.body?.password ?? "");
      if (pw.length < 8)
        return html(
          res,
          422,
          v.setupPage("Das Passwort braucht mindestens 8 Zeichen."),
        );
      if (pw !== String(req.body?.password2 ?? ""))
        return html(
          res,
          422,
          v.setupPage("Die Passwörter stimmen nicht überein."),
        );
      store.setKv(ADMIN_KEY, hashPassword(pw));
      startSession(req, res);
      res.redirect(303, "/");
    });

    app.get("/login", (_req, res) => html(res, 200, v.loginPage()));

    app.post("/login", async (req, res) => {
      if (
        !verifyPassword(
          String(req.body?.password ?? ""),
          store.getKv(ADMIN_KEY)!,
        )
      ) {
        await sleep(failDelayMs); // slows down guessing
        return html(res, 401, v.loginPage("Falsches Passwort"));
      }
      startSession(req, res);
      res.redirect(303, "/");
    });

    app.post("/logout", (req, res) => {
      const token = cookieOf(req);
      if (token) store.deleteSession(token);
      res.clearCookie(COOKIE, { path: "/" });
      res.redirect(303, "/login");
    });

    // Everything below needs a session.
    app.use(auth);
  }

  // ---------- dashboard ----------

  function renderDashboard(
    res: Response,
    status: number,
    opts: {
      filter?: string;
      form?: number | null;
      page?: number;
      error?: string;
    } = {},
  ) {
    const s = settings.get();
    const missing = settings.missing(s);
    const filter = opts.filter ?? "";
    // An unknown form in the URL shows everything.
    const form = s.forms.some((f) => f.pollId === opts.form)
      ? opts.form!
      : null;
    const countsByPoll = store.countsByPoll();
    const forms = s.forms.map((f): v.FormCard => {
      const lastRaw = store.getKv(formKey("last_poll", f.pollId));
      const ready = settings.isReady(f, s);
      return {
        pollId: f.pollId,
        title: f.title,
        // A started form stays "active" (with its pause button) even when it is not ready any more:
        // the sender still mails its queued rows, so the admin must be able to stop it.
        state: f.enabled
          ? "active"
          : !ready
            ? "unconfigured"
            : store.getKv(formKey("activated", f.pollId)) === "1"
              ? "paused"
              : "ready",
        ready,
        missing: settings.formMissing(f),
        lastPoll: lastRaw ? JSON.parse(lastRaw) : null,
        counts: countsByPoll.get(f.pollId) ?? {},
      };
    });
    const counts =
      form === null
        ? sumCounts(countsByPoll.values())
        : (countsByPoll.get(form) ?? {});
    const total =
      filter === STALE_FILTER
        ? store.countStale(now(), form)
        : filter
          ? (counts[filter] ?? 0)
          : Object.values(counts).reduce((a, b) => a + b, 0);
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const page = Math.min(Math.max(1, opts.page ?? 1), pages);
    const titles = new Map(s.forms.map((f) => [f.pollId, f.title]));
    const rows = store
      .list(filter, PAGE_SIZE, (page - 1) * PAGE_SIZE, form, now())
      .map((r) => ({
        ...r,
        stale: store.isStale(r, now()),
        formTitle: titles.get(r.pollId) ?? `#${r.pollId}`,
      }));
    html(
      res,
      status,
      v.dashboardPage({
        now: now(),
        missing,
        forms,
        counts,
        rows,
        filter,
        form,
        page,
        pages,
        staleCount: store.countStale(now()),
        error: opts.error,
      }),
    );
  }

  app.get("/", (req, res) =>
    renderDashboard(res, 200, {
      filter: String(req.query.status ?? ""),
      form: idOf(req.query.form),
      page: idOf(req.query.page) ?? 1,
    }),
  );

  /** The form named in the URL (:pollId), or null after answering 404. */
  const formOf = (req: Request, res: Response): FormConfig | null => {
    const id = idOf(req.params.pollId);
    const f = id === null ? undefined : settings.form(id);
    if (!f) {
      res.status(404).type("text").send("Formular nicht gefunden");
      return null;
    }
    return f;
  };
  const notReady = (res: Response) =>
    renderDashboard(res, 422, {
      error: "Die Einrichtung ist noch nicht vollständig.",
    });

  app.post("/forms/:pollId/activate", (req, res) => {
    const f = formOf(req, res);
    if (!f) return;
    if (!settings.isReady(f)) return notReady(res);
    settings.updateForm(f.pollId, {
      enabled: true,
      sendExisting: text(req, "sendExisting") === "1",
    });
    store.setKv(formKey("activated", f.pollId), "1"); // from now on "disabled" means "paused", not "never started"
    res.redirect(303, "/");
  });
  app.post("/forms/:pollId/pause", (req, res) => {
    const f = formOf(req, res);
    if (!f) return;
    settings.updateForm(f.pollId, { enabled: false });
    res.redirect(303, "/");
  });
  app.post("/forms/:pollId/resume", (req, res) => {
    const f = formOf(req, res);
    if (!f) return;
    if (!settings.isReady(f)) return notReady(res);
    settings.updateForm(f.pollId, { enabled: true });
    res.redirect(303, "/");
  });

  const rowAction =
    (op: (id: number) => void) => (req: Request, res: Response) => {
      const id = idOf(req.params.id);
      if (id === null) return void res.status(400).send("bad id");
      op(id);
      res.redirect(303, "/");
    };
  app.post(
    "/retry/:id",
    rowAction((id) => store.requeue(id)),
  );
  app.post(
    "/confirm/:id",
    rowAction((id) => store.forceSent(id, now())),
  );

  // ---------- settings (admin: API key, technical options, SMTP, sending rules) ----------

  function renderSettings(
    res: Response,
    status: number,
    extra: { notice?: string; error?: string } = {},
  ) {
    html(
      res,
      status,
      v.settingsPage({ s: maskSecrets(settings.get()), ...extra }),
    );
  }

  app.get("/settings", (req, res) =>
    renderSettings(res, 200, { notice: v.noticeFor(req.query.msg) }),
  );

  app.post("/settings/lamapoll/key", async (req, res) => {
    const apiKey = text(req, "apiKey");
    if (!apiKey)
      return renderSettings(res, 422, {
        error: "Bitte einen API-Schlüssel eingeben.",
      });
    try {
      await createApi({ baseUrl: settings.get().baseUrl, apiKey }).listPolls(); // proves the key works
    } catch (e) {
      return renderSettings(res, 422, { error: errorMessage(e) }); // not saved
    }
    settings.update({ apiKey });
    res.redirect(303, "/settings?msg=key");
  });

  // ---------- forms (add/remove, fields per form) ----------

  async function renderForms(
    res: Response,
    status: number,
    extra: { notice?: string; error?: string } = {},
  ) {
    const s = settings.get();
    let polls: LamaPoll[] | null = null;
    let pollsError: string | undefined;
    if (s.apiKey) {
      try {
        polls = await createApi(s).listPolls();
      } catch (e) {
        pollsError = errorMessage(e);
      }
    }
    html(
      res,
      status,
      v.formsPage({
        hasKey: s.apiKey !== "",
        polls,
        pollsError,
        templates: s.templates,
        defaultTemplateName: defaultTemplate(s).name,
        forms: s.forms.map((f) => ({
          form: f,
          choices: choicesOf(f.questions, s),
        })),
        ...extra,
      }),
    );
  }

  app.get("/forms", (req, res) =>
    renderForms(res, 200, { notice: v.noticeFor(req.query.msg) }),
  );

  /** The questions a field picker offers, labelled in the configured language. */
  const choicesOf = (
    questions: LamaQuestion[],
    s: SettingsData = settings.get(),
  ): FieldChoice[] => fieldChoices(questions, s.lang || "de");
  const varsOf = (questions: LamaQuestion[]): Set<string> =>
    new Set(choicesOf(questions).map((c) => c.varname));

  /** Guesses sensible defaults for the pickers: the "E-Mail" question, "Vorname" and "Nachname". */
  function guessFields(choices: FieldChoice[]) {
    const find = (re: RegExp) =>
      choices.find((c) => re.test(c.label))?.varname ?? "";
    return {
      emailVar: choices.find((c) => c.likelyEmail)?.varname ?? "",
      firstNameVar: find(/^(vorname|first ?name)$/i),
      lastNameVar: find(/^(nachname|familienname|last ?name|surname)$/i),
    };
  }

  /** Adds a form: loads its questions and guesses the fields. It starts paused ("Starten" on the dashboard). */
  app.post("/forms", async (req, res) => {
    const s = settings.get();
    const id = idOf(text(req, "pollId"));
    try {
      const poll =
        id === null
          ? undefined
          : (await createApi(s).listPolls()).find((p) => p.id === id);
      if (!poll)
        return renderForms(res, 422, {
          error: "Bitte eine Umfrage aus der Liste wählen.",
        });
      const questions = await createApi(s).listQuestions(poll.id);
      // Checked after loading the questions, so a double click cannot add it twice.
      if (settings.form(poll.id))
        return renderForms(res, 422, {
          error: "Dieses Formular ist schon hinzugefügt.",
        });
      settings.addForm(
        newForm(
          poll.id,
          poll.name ?? "",
          questions,
          guessFields(choicesOf(questions, s)),
        ),
      );
    } catch (e) {
      return renderForms(res, 502, {
        error: `LamaPoll hat nicht geantwortet. Bitte später noch einmal versuchen. (${errorMessage(e)})`,
      });
    }
    res.redirect(303, `/forms?msg=formAdded#form-${id}`);
  });

  /** Saves a form's questions (e-mail, name) and its mail template (empty = whatever the default is). */
  app.post("/forms/:pollId", (req, res) => {
    const f = formOf(req, res);
    if (!f) return;
    const valid = varsOf(f.questions);
    const emailVar = text(req, "emailVar"),
      firstNameVar = text(req, "firstNameVar"),
      lastNameVar = text(req, "lastNameVar"),
      rawTemplate = text(req, "templateId");
    const template = rawTemplate === "" ? null : templateOf(rawTemplate);
    if (!valid.has(emailVar))
      return renderForms(res, 422, {
        error: "Bitte die Frage wählen, in der die E-Mail-Adresse steht.",
      });
    if (
      (firstNameVar && !valid.has(firstNameVar)) ||
      (lastNameVar && !valid.has(lastNameVar))
    )
      return renderForms(res, 422, {
        error: "Bitte für Vor- und Nachname eine Frage aus der Liste wählen.",
      });
    if (template === undefined)
      return renderForms(res, 422, {
        error: "Diesen Mail-Text gibt es nicht mehr.",
      });
    settings.updateForm(f.pollId, {
      emailVar,
      firstNameVar,
      lastNameVar,
      formerVars: {}, // chosen anew
      templateId: template?.id ?? null,
    });
    res.redirect(303, `/forms?msg=formSaved#form-${f.pollId}`);
  });

  app.post("/forms/:pollId/refresh", async (req, res) => {
    const old = formOf(req, res);
    if (!old) return;
    const id = old.pollId;
    try {
      const questions = await createApi(settings.get()).listQuestions(id);
      const valid = varsOf(questions);
      // Removed (and maybe re-added), started or paused meanwhile: the answer belongs to an old form.
      if (!settings.isCurrent(old)) return void res.redirect(303, "/forms");
      const f = settings.form(id)!; // fields may have changed meanwhile
      // A field the poll no longer has is cleared (so the form counts as unconfigured), but remembered for display.
      const cleared: Partial<FormConfig> = {};
      const formerVars = { ...f.formerVars };
      for (const k of ["emailVar", "firstNameVar", "lastNameVar"] as const)
        if (f[k] && !valid.has(f[k])) {
          cleared[k] = "";
          formerVars[k] = f[k];
        }
      settings.updateForm(id, { questions, ...cleared, formerVars });
    } catch (e) {
      return renderForms(res, 502, { error: errorMessage(e) });
    }
    res.redirect(303, "/forms?msg=refresh");
  });

  /** Removes a form and deletes its signups and state, so adding it again starts from scratch. */
  app.post("/forms/:pollId/remove", (req, res) => {
    const f = formOf(req, res);
    if (!f) return;
    if (text(req, "confirm") !== "1")
      return renderForms(res, 422, {
        error:
          "Bitte bestätigen, dass alle Einträge des Formulars gelöscht werden.",
      });
    settings.removeForm(f.pollId);
    res.redirect(303, "/forms?msg=formRemoved");
  });

  app.post("/settings/advanced", (req, res) => {
    const baseUrl = text(req, "baseUrl").replace(/\/+$/, "");
    const lang = text(req, "lang"),
      format = text(req, "dateFromFormat");
    const interval = int(text(req, "pollIntervalSec"), 5, 3600);
    if (!/^https?:\/\/\S+$/.test(baseUrl))
      return renderSettings(res, 422, {
        error: "Die API-Adresse muss mit http:// oder https:// beginnen.",
      });
    if (lang && !/^[a-z]{2}$/.test(lang))
      return renderSettings(res, 422, {
        error: "Die Sprache muss ein Kürzel wie „de“ sein.",
      });
    if (format !== "date" && format !== "datetime")
      return renderSettings(res, 422, { error: "Ungültiges Datumsformat." });
    if (interval === null)
      return renderSettings(res, 422, {
        error: "Das Intervall muss zwischen 5 und 3600 Sekunden liegen.",
      });
    settings.update({
      baseUrl,
      lang,
      dateFromFormat: format,
      pollIntervalSec: interval,
    });
    res.redirect(303, "/settings?msg=advanced");
  });

  app.post("/settings/smtp", (req, res) => {
    const host = text(req, "smtpHost"),
      user = text(req, "smtpUser"),
      fromEmail = text(req, "fromEmail"),
      replyTo = text(req, "replyTo");
    const security = text(req, "smtpSecurity");
    const port = int(text(req, "smtpPort"), 1, 65535);
    if (!host)
      return renderSettings(res, 422, {
        error: "Bitte einen SMTP-Server angeben.",
      });
    if (port === null)
      return renderSettings(res, 422, { error: "Ungültiger Port." });
    if (security !== "starttls" && security !== "tls" && security !== "none")
      return renderSettings(res, 422, { error: "Ungültige Verschlüsselung." });
    if (!validEmail(fromEmail))
      return renderSettings(res, 422, { error: "Ungültige Absender-Adresse." });
    if (replyTo && !validEmail(replyTo))
      return renderSettings(res, 422, {
        error: "Ungültige „Antwort an“-Adresse.",
      });
    const typed = String(req.body?.smtpPassword ?? "");
    settings.update({
      smtpHost: host,
      smtpPort: port,
      smtpSecurity: security,
      smtpUser: user,
      fromEmail,
      replyTo,
      fromName: text(req, "fromName"),
      smtpPassword: !user
        ? ""
        : typed !== ""
          ? typed
          : settings.get().smtpPassword, // empty field keeps the saved password
    });
    res.redirect(303, "/settings?msg=smtp");
  });

  app.post("/settings/smtp/verify", async (_req, res) => {
    const s = settings.get();
    if (!s.smtpHost)
      return renderSettings(res, 422, {
        error: "Bitte zuerst den SMTP-Server speichern.",
      });
    try {
      await createMailer(s).verify();
    } catch (e) {
      return renderSettings(res, 502, {
        error: `SMTP-Verbindung fehlgeschlagen: ${errorMessage(e)}`,
      });
    }
    renderSettings(res, 200, { notice: "Verbindung erfolgreich." });
  });

  app.post("/settings/sending", (req, res) => {
    const rate = Number(text(req, "ratePerSec"));
    const attempts = int(text(req, "maxAttempts"), 1, 20);
    const cap = int(text(req, "perAddressCap"), 0, 1000);
    const siteUrl = text(req, "siteUrl");
    const adminEmail = text(req, "adminEmail");
    if (!(rate >= 0.1 && rate <= 50))
      return renderSettings(res, 422, {
        error: "Mails pro Sekunde: 0,1 bis 50.",
      });
    if (attempts === null)
      return renderSettings(res, 422, {
        error: "Versuche pro Mail: 1 bis 20.",
      });
    if (cap === null)
      return renderSettings(res, 422, {
        error: "Mails pro Adresse und Stunde: 0 bis 1000.",
      });
    if (siteUrl && !/^https?:\/\/\S+$/.test(siteUrl))
      return renderSettings(res, 422, {
        error: "Die Website-URL muss mit http:// oder https:// beginnen.",
      });
    if (adminEmail && !validEmail(adminEmail))
      return renderSettings(res, 422, {
        error: "Ungültige Adresse für Fehler-Benachrichtigungen.",
      });
    settings.update({
      ratePerSec: rate,
      maxAttempts: attempts,
      perAddressCap: cap,
      siteUrl,
      adminEmail,
    });
    res.redirect(303, "/settings?msg=sending");
  });

  // ---------- mail templates ----------

  const preview = (subject: string, body: string) =>
    renderMail(subject, body, {
      ...SAMPLE_CONTEXT,
      siteUrl: settings.get().siteUrl || SAMPLE_CONTEXT.siteUrl,
    });

  /** Page data for the template editor; `edit` = the (possibly unsaved) values shown in the editor. */
  function templateView(edit: v.TemplateEdit): v.TemplateView {
    const s = settings.get();
    return {
      templates: s.templates,
      defaultId: s.defaultTemplateId,
      usedBy: s.forms
        .filter((f) => mailTemplateOf(s, f).id === edit.id)
        .map((f) => f.title),
      edit,
    };
  }
  /** The template being edited in a POST: from the URL (:id) or the hidden field "id". */
  const templateOf = (raw: unknown): MailTemplate | undefined => {
    const id = idOf(raw);
    return settings.get().templates.find((t) => t.id === id);
  };
  const posted = (req: Request, id: number): v.TemplateEdit => ({
    id,
    name: text(req, "name"),
    subject: text(req, "subject"),
    body: String(req.body?.body ?? ""),
  });
  const templateNotFound = (res: Response) =>
    void res.status(404).type("text").send("Mail-Text nicht gefunden");

  app.get("/template", (_req, res) => res.redirect(301, "/templates")); // 1.1 bookmarks

  app.get("/templates", (req, res) => {
    const t = templateOf(req.query.id) ?? defaultTemplate(settings.get());
    html(
      res,
      200,
      v.templatePage({
        ...templateView({ ...t }),
        notice: v.noticeFor(req.query.msg),
      }),
    );
  });

  /** A new template starts as a copy of the default one. */
  app.post("/templates", (req, res) => {
    const base = defaultTemplate(settings.get());
    const name = text(req, "name") || "Neuer Mail-Text";
    const id = settings.addTemplate(name, base.subject, base.body);
    res.redirect(303, `/templates?id=${id}`);
  });

  app.post("/templates/preview", (req, res) => {
    const edit = posted(req, templateOf(req.body?.id)?.id ?? 0);
    html(
      res,
      200,
      v.templatePage({
        ...templateView(edit),
        preview: preview(edit.subject, edit.body),
      }),
    );
  });

  app.post("/templates/test", async (req, res) => {
    const edit = posted(req, templateOf(req.body?.id)?.id ?? 0);
    const { subject, body } = edit;
    const to = text(req, "to");
    const view = templateView(edit);
    if (!validEmail(to))
      return html(
        res,
        400,
        v.templatePage({ ...view, error: "Ungültige Empfänger-Adresse." }),
      );
    const mail = preview(subject, body);
    try {
      await createMailer(settings.get()).send({
        to,
        toName: SAMPLE_CONTEXT.name,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
      });
    } catch (e) {
      return html(
        res,
        502,
        v.templatePage({
          ...view,
          preview: mail,
          error: `Senden fehlgeschlagen: ${errorMessage(e)}`,
        }),
      );
    }
    html(
      res,
      200,
      v.templatePage({
        ...view,
        preview: mail,
        notice: `Test-Mail an ${to} gesendet.`,
      }),
    );
  });

  app.post("/templates/:id", (req, res) => {
    const t = templateOf(req.params.id);
    if (!t) return templateNotFound(res);
    const edit = posted(req, t.id);
    if (!edit.subject || !edit.name)
      return html(
        res,
        422,
        v.templatePage({
          ...templateView(edit),
          error: "Name und Betreff dürfen nicht leer sein.",
        }),
      );
    settings.updateTemplate(t.id, {
      name: edit.name,
      subject: edit.subject,
      body: edit.body,
    });
    res.redirect(303, `/templates?id=${t.id}&msg=saved`);
  });

  app.post("/templates/:id/default", (req, res) => {
    const t = templateOf(req.params.id);
    if (!t) return templateNotFound(res);
    settings.setDefaultTemplate(t.id);
    res.redirect(303, `/templates?id=${t.id}&msg=defaultTemplate`);
  });

  /** Removes a template; forms that used it fall back to the default. */
  app.post("/templates/:id/remove", (req, res) => {
    const t = templateOf(req.params.id);
    if (!t) return templateNotFound(res);
    const fail = (error: string) =>
      html(res, 422, v.templatePage({ ...templateView({ ...t }), error }));
    if (text(req, "confirm") !== "1")
      return fail("Bitte das Löschen bestätigen.");
    try {
      settings.removeTemplate(t.id); // refuses the default template
    } catch (e) {
      return fail(errorMessage(e));
    }
    res.redirect(303, "/templates?msg=templateRemoved");
  });

  // ---------- account ----------

  app.get("/account", (req, res) =>
    html(res, 200, v.accountPage(v.noticeFor(req.query.msg))),
  );

  app.post("/account/password", (req, res) => {
    const next = String(req.body?.next ?? "");
    if (
      !verifyPassword(String(req.body?.current ?? ""), store.getKv(ADMIN_KEY)!)
    )
      return html(
        res,
        422,
        v.accountPage(undefined, "Das aktuelle Passwort ist falsch."),
      );
    if (next.length < 8)
      return html(
        res,
        422,
        v.accountPage(
          undefined,
          "Das neue Passwort braucht mindestens 8 Zeichen.",
        ),
      );
    if (next !== String(req.body?.next2 ?? ""))
      return html(
        res,
        422,
        v.accountPage(undefined, "Die Passwörter stimmen nicht überein."),
      );
    store.setKv(ADMIN_KEY, hashPassword(next));
    store.deleteAllSessions(); // logs out every other device
    startSession(req, res);
    res.redirect(303, "/account?msg=password");
  });

  // Unexpected errors: show a plain message instead of a stack trace.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error("request failed:", err);
    res.status(500).type("text").send("Interner Fehler");
  });

  return { app, setupToken, staleAfterMs: STALE_SENDING_MS };
}
