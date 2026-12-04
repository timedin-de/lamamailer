// Server-rendered HTML pages (German UI). The markup lives in ./templates/*.html (Handlebars); this file only
// prepares the data. {{value}} is HTML-escaped by Handlebars; {{{raw}}} is used only for the page body in layout.html.
//
// Everything except the settings page is written for non-technical users: plain German, no variable names, no raw
// error codes up front (technical details only behind "Technische Details").
import { readFileSync } from "node:fs";
import Handlebars from "handlebars";
import type {
  FormConfig,
  MailTemplate,
  SettingsData,
} from "../core/settings.ts";
import { STALE_FILTER, type Signup, type Status } from "../core/store.ts";
import type { FieldChoice, LamaPoll } from "../core/types.ts";

const hbs = Handlebars.create();
const source = (name: string): string =>
  readFileSync(new URL(`./templates/${name}.html`, import.meta.url), "utf8");
hbs.registerPartial("messages", source("partials/messages"));
hbs.registerPartial("options", source("partials/options"));

const compile = (name: string) => hbs.compile(source(name));
const templates = {
  layout: compile("layout"),
  setup: compile("setup"),
  login: compile("login"),
  noProxyUser: compile("no-proxy-user"),
  dashboard: compile("dashboard"),
  settings: compile("settings"),
  forms: compile("forms"),
  template: compile("template"),
  account: compile("account"),
};

type Nav = "dashboard" | "forms" | "template" | "settings" | "account" | "";
type Page = Exclude<keyof typeof templates, "layout">;

/** A rendered page body; `page()` wraps it in the layout once the viewer is known. */
export interface View {
  title: string;
  nav: Nav;
  body: string;
}

/** Who is looking: `proxyUser` is set when an auth proxy logged the user in (no own login, password or logout). */
export interface Viewer {
  proxyUser?: string;
  logoutUrl?: string; // the proxy's sign-out URL, if configured
}

function render(page: Page, title: string, data: object, nav: Nav = ""): View {
  return { title, nav, body: templates[page](data) };
}

export const page = (view: View, viewer: Viewer = {}): string =>
  templates.layout({
    title: view.title,
    nav: view.nav ? { [view.nav]: true } : null,
    proxyUser: viewer.proxyUser,
    logoutUrl: viewer.logoutUrl,
    body: view.body,
  });

interface Option {
  value: string;
  label: string;
  selected: boolean;
}
const opt = (value: string, label: string, selected: boolean): Option => ({
  value,
  label,
  selected,
});
/** An <optgroup> in the "options" partial. */
interface OptGroup {
  group: string;
  options: Option[];
}

type Tone = "ok" | "warn" | "bad" | "info" | "";

const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

// ---------- time ----------

const dateTime = (ms: number) =>
  new Date(ms).toLocaleString("de-DE", {
    dateStyle: "medium",
    timeStyle: "short",
  });

/** "gerade eben", "vor 5 Min.", "vor 3 Std.", else the date. */
export function ago(ms: number, now: number): string {
  const min = Math.round((now - ms) / 60_000);
  if (min < 1) return "gerade eben";
  if (min < 60) return `vor ${min} Min.`;
  if (min < 24 * 60) return `vor ${Math.round(min / 60)} Std.`;
  return `am ${dateTime(ms)}`;
}

// ---------- setup / login ----------

export const setupPage = (error?: string): View =>
  render("setup", "Einrichtung", { error });

export const loginPage = (error?: string): View =>
  render("login", "Anmelden", { error });

/** Auth header mode, request without a user: it did not come through the auth proxy. */
export const noProxyUserPage = (): View =>
  render("noProxyUser", "Kein Zugriff", {});

// ---------- dashboard ----------

export type DashState = "unconfigured" | "ready" | "active" | "paused";
interface LastPoll {
  at: number;
  ok: boolean;
  error?: string;
  added?: number;
  fetched?: number;
}
/** One form on the dashboard: its state, last poll and counts. */
export interface FormCard {
  pollId: number;
  title: string;
  state: DashState;
  ready: boolean; // global settings and this form are complete (polling needs it, "active" does not imply it)
  missing: string[]; // what this form still needs
  lastPoll: LastPoll | null;
  counts: Record<string, number>;
}
export interface DashboardView {
  now: number;
  missing: string[]; // global settings still missing
  forms: FormCard[];
  counts: Record<string, number>; // of the list below (all forms or the filtered one)
  rows: (Signup & { stale: boolean; formTitle: string })[];
  filter: string;
  form: number | null; // form filter
  page: number; // 1-based, already clamped to 1..pages
  pages: number;
  staleCount: number;
  error?: string;
}

const STATUS: Record<Status, { label: string; tone: Tone }> = {
  sent: { label: "Gesendet", tone: "ok" },
  pending: { label: "Wartet auf Versand", tone: "info" },
  sending: { label: "Wird gesendet", tone: "info" },
  failed: { label: "Fehlgeschlagen", tone: "bad" },
  skipped: { label: "Übersprungen", tone: "" },
};
const STATUS_ORDER: Status[] = [
  "sent",
  "pending",
  "sending",
  "failed",
  "skipped",
];
const STALE = { label: "Unklar", tone: "warn" as Tone };

const FORM_STATE: Record<DashState, { label: string; tone: Tone }> = {
  active: { label: "Aktiv", tone: "ok" },
  paused: { label: "Pausiert", tone: "warn" },
  ready: { label: "Bereit zum Start", tone: "info" },
  unconfigured: { label: "Noch nicht fertig", tone: "" },
};

/** What a form still needs, in words a non-technical user understands. */
const FORM_MISSING: Record<string, string> = {
  "E-Mail-Feld": "in welcher Frage die E-Mail-Adresse steht",
};

/**
 * Why a row has its status, in plain words; `tech` is the raw message for "Technische Details" (or undefined
 * when the plain text already says everything).
 */
export function reasonFor(r: Signup & { stale: boolean }): {
  text: string;
  tech?: string;
} | null {
  const e = r.error;
  if (r.stale)
    return {
      text: "Das Senden wurde unterbrochen. Ob die Mail angekommen ist, ist unklar.",
    };
  if (!e) return null;
  if (e === "confirmed manually")
    return { text: "Von Hand als angekommen bestätigt." };
  if (e.includes("ungültige oder fehlende E-Mail-Adresse"))
    return { text: "Die E-Mail-Adresse ist ungültig oder fehlt." };
  if (e.includes("vor dem ersten Start"))
    return {
      text: "War schon vor dem Start da und wird darum nicht angeschrieben.",
    };
  if (e.includes("Mails/Stunde"))
    return {
      text: "Zu viele Mails an diese Adresse in kurzer Zeit (Schutz vor Missbrauch).",
      tech: e,
    };
  if (r.status === "pending")
    return {
      text: "Das Senden hat nicht geklappt. Es wird automatisch noch einmal versucht.",
      tech: e,
    };
  if (/^5\d\d\b/.test(e.trim()))
    return {
      text: "Der Empfänger-Server hat die Mail abgelehnt. Vielleicht gibt es die Adresse nicht.",
      tech: e,
    };
  return { text: "Die Mail konnte nicht gesendet werden.", tech: e };
}

/** Dashboard URL keeping the filters. */
function dashUrl(filter: string, form: number | null, page?: number): string {
  const q = new URLSearchParams();
  if (form !== null) q.set("form", String(form));
  if (filter) q.set("status", filter);
  if (page !== undefined) q.set("page", String(page));
  return `/?${q}`;
}

/** Counts as "Gesendet (3)" links in a fixed order; only statuses that occur. */
const statusLinks = (
  c: Record<string, number>,
  form: number | null,
  current?: string,
) =>
  STATUS_ORDER.filter((s) => c[s]).map((s) => ({
    label: STATUS[s].label,
    n: c[s],
    tone: STATUS[s].tone,
    url: dashUrl(s, form),
    cur: s === current,
  }));

export function dashboardPage(v: DashboardView): View {
  const total = Object.values(v.counts).reduce((a, b) => a + b, 0);
  return render(
    "dashboard",
    "Übersicht",
    {
      error: v.error,
      // "Formular" is not an admin task: an empty form list gets its own invitation below
      missing: v.missing.filter((m) => m !== "Formular"),
      noForms: v.forms.length === 0,
      forms: v.forms.map((f) => ({
        pollId: f.pollId,
        title: f.title,
        is: { [f.state]: true },
        // Started, but settings or fields went missing afterwards: queued mails still go out, nothing new is fetched.
        notReady: f.state === "active" && !f.ready,
        badge: FORM_STATE[f.state],
        missing: f.missing.map((m) => FORM_MISSING[m] ?? m),
        lastPoll: (f.state === "active" || f.state === "paused") &&
          f.lastPoll && {
            ok: f.lastPoll.ok,
            ago: ago(f.lastPoll.at, v.now),
            added: f.lastPoll.added
              ? plural(f.lastPoll.added, "neue Anmeldung", "neue Anmeldungen")
              : "",
            error: f.lastPoll.error,
          },
        stats: statusLinks(f.counts, f.pollId),
      })),
      staleCount: v.staleCount,
      staleMails: plural(v.staleCount, "Mail", "Mails"),
      staleOne: v.staleCount === 1,
      staleUrl: dashUrl(STALE_FILTER, null),
      formOptions: v.forms.length > 1 && [
        opt("", "Alle Formulare", v.form === null),
        ...v.forms.map((f) =>
          opt(String(f.pollId), f.title, f.pollId === v.form),
        ),
      ],
      filter: v.filter,
      allUrl: dashUrl("", v.form),
      total,
      chips: statusLinks(v.counts, v.form, v.filter),
      pager: v.pages > 1 && {
        page: v.page,
        pages: v.pages,
        prev: v.page > 1 && dashUrl(v.filter, v.form, v.page - 1),
        next: v.page < v.pages && dashUrl(v.filter, v.form, v.page + 1),
      },
      rows: v.rows.map((r) => ({
        id: r.id,
        name: r.name,
        email: r.email,
        formTitle: r.formTitle,
        createdAt: dateTime(r.createdAt),
        status: r.stale ? STALE : STATUS[r.status],
        reason: reasonFor(r),
        stale: r.stale,
        canRetry: r.stale || r.status === "failed" || r.status === "skipped",
      })),
      showFormColumn: v.forms.length > 1 && v.form === null,
    },
    "dashboard",
  );
}

// ---------- settings (admin) ----------

export interface SettingsView {
  s: SettingsData; // secrets already masked
  notice?: string;
  error?: string;
}

const NOTICES: Record<string, string> = {
  key: "API-Schlüssel gespeichert und geprüft.",
  formAdded:
    "Formular hinzugefügt. Prüfen Sie unten die Angaben und starten Sie es dann auf der Übersicht.",
  formRemoved: "Formular entfernt.",
  formSaved: "Gespeichert.",
  defaultTemplate: "Das ist jetzt der Standard-Text.",
  templateRemoved: "Mail-Text gelöscht.",
  refresh: "Fragen neu geladen.",
  advanced: "Erweiterte Einstellungen gespeichert.",
  smtp: "E-Mail-Versand gespeichert. Tipp: Mit „Verbindung testen“ prüfen.",
  sending: "Versand-Regeln gespeichert.",
  saved: "Gespeichert.",
  password: "Passwort geändert.",
};
export const noticeFor = (key: unknown): string | undefined =>
  typeof key === "string" ? NOTICES[key] : undefined;

export function settingsPage(v: SettingsView): View {
  const { s } = v;
  return render(
    "settings",
    "Einstellungen",
    {
      s,
      notice: v.notice,
      error: v.error,
      status: {
        lamapoll: s.apiKey !== "",
        mail: s.smtpHost !== "" && s.fromEmail !== "",
      },
      dateFromOptions: [
        opt("date", "Nur Datum (empfohlen)", s.dateFromFormat === "date"),
        opt("datetime", "Datum und Uhrzeit", s.dateFromFormat === "datetime"),
      ],
      securityOptions: [
        opt(
          "starttls",
          "STARTTLS – üblich, Port 587",
          s.smtpSecurity === "starttls",
        ),
        opt("tls", "SSL/TLS – Port 465", s.smtpSecurity === "tls"),
        opt("none", "Keine – nur im eigenen Netz", s.smtpSecurity === "none"),
      ],
    },
    "settings",
  );
}

// ---------- forms ----------

export interface FormsView {
  hasKey: boolean;
  polls: LamaPoll[] | null; // null: no key or the list could not be loaded
  pollsError?: string;
  templates: MailTemplate[];
  defaultTemplateName: string;
  forms: { form: FormConfig; choices: FieldChoice[] }[];
  notice?: string;
  error?: string;
}

export function formsPage(v: FormsView): View {
  const added = new Set(v.forms.map(({ form }) => form.pollId));
  const notAdded = (v.polls ?? []).filter((p) => !added.has(p.id));
  return render(
    "forms",
    "Formulare",
    {
      hasKey: v.hasKey,
      notice: v.notice,
      error: v.error,
      pollsError: v.pollsError,
      pollsLoaded: v.polls !== null, // [] is a successful (empty) answer, not an error
      hasPolls: (v.polls ?? []).length > 0,
      addOptions: notAdded.length > 0 && [
        opt("", "— Umfrage wählen —", true),
        ...notAdded.map((p) => opt(String(p.id), p.name ?? `#${p.id}`, false)),
      ],
      forms: v.forms.map(({ form: f, choices }) => {
        // Questions by their text, grouped by page (choices come in page order). The variable name only where
        // two questions on the same page have the same text; on different pages the group tells them apart.
        const textKey = (c: FieldChoice) => `${c.page ?? ""}\n${c.label}`;
        const seen = new Map<string, number>();
        for (const c of choices)
          seen.set(textKey(c), (seen.get(textKey(c)) ?? 0) + 1);
        const label = (c: FieldChoice) =>
          (seen.get(textKey(c)) ?? 0) > 1
            ? `${c.label} (${c.varname})`
            : c.label;
        const fieldOptions = (
          current: string,
          former: string | undefined,
          required: boolean,
        ): (Option | OptGroup)[] => {
          // A saved field that is no longer a choice must not silently become the first option (the browser's
          // pick when nothing is selected): select the empty option and name the old field. That field is either
          // still saved or was cleared by a question reload (`former`, for display only).
          const old = current || former || "";
          const gone =
            old !== "" && !choices.some((c) => c.varname === old)
              ? ` (bisher ${old}, nicht mehr in der Umfrage)`
              : "";
          const out: (Option | OptGroup)[] = required
            ? current === "" || gone
              ? [opt("", `— bitte ${gone ? "neu " : ""}wählen${gone} —`, true)]
              : []
            : [
                opt(
                  "",
                  `— nicht verwenden${gone} —`,
                  current === "" || gone !== "",
                ),
              ];
          let group: OptGroup | null = null;
          for (const c of choices) {
            const o = opt(c.varname, label(c), c.varname === current);
            if (c.page === null) {
              out.push(o);
              group = null;
            } else if (group?.group === `Seite ${c.page}`) {
              group.options.push(o);
            } else {
              group = { group: `Seite ${c.page}`, options: [o] };
              out.push(group);
            }
          }
          return out;
        };
        return {
          pollId: f.pollId,
          title: f.title,
          enabled: f.enabled,
          needsEmail: f.emailVar === "",
          emailOptions: fieldOptions(f.emailVar, f.formerVars?.emailVar, true),
          firstNameOptions: fieldOptions(
            f.firstNameVar,
            f.formerVars?.firstNameVar,
            false,
          ),
          lastNameOptions: fieldOptions(
            f.lastNameVar,
            f.formerVars?.lastNameVar,
            false,
          ),
          noChoices: choices.length === 0,
          templateOptions: [
            opt(
              "",
              `Standard-Mail-Text (zurzeit „${v.defaultTemplateName}“)`,
              f.templateId === null,
            ),
            ...v.templates.map((t) =>
              opt(String(t.id), t.name, t.id === f.templateId),
            ),
          ],
        };
      }),
    },
    "forms",
  );
}

// ---------- mail templates ----------

/** What the editor shows: a saved template or unsaved input (id 0 = no template, e.g. a bad hidden field). */
export type TemplateEdit = MailTemplate;

export interface TemplateView {
  templates: MailTemplate[];
  defaultId: number;
  edit: TemplateEdit;
  usedBy: string[]; // titles of the forms that send the edited template
  notice?: string;
  error?: string;
  preview?: { subject: string; html: string; text: string; unknown: string[] };
}

/** Insert buttons of the editor: placeholder and its plain name (the editor shows the name as a chip). */
export const PLACEHOLDERS: { code: string; label: string }[] = [
  { code: "{first_name}", label: "Vorname" },
  { code: "{last_name}", label: "Nachname" },
  { code: "{name}", label: "Ganzer Name" },
  { code: "{email}", label: "E-Mail-Adresse" },
  { code: "{answers}", label: "Alle Antworten" },
  { code: "{site_url}", label: "Website" },
];

const templateLabel = (t: MailTemplate, defaultId: number) =>
  t.id === defaultId ? `${t.name} (Standard)` : t.name;

export function templatePage(v: TemplateView): View {
  return render(
    "template",
    "Mail-Texte",
    {
      ...v,
      placeholders: PLACEHOLDERS,
      templateOptions: v.templates.map((t) =>
        opt(String(t.id), templateLabel(t, v.defaultId), t.id === v.edit.id),
      ),
      isDefault: v.edit.id === v.defaultId,
      saved: v.edit.id > 0,
      preview: v.preview && {
        ...v.preview,
        unknown: v.preview.unknown.map((u) => `{${u}}`),
      },
    },
    "template",
  );
}

// ---------- account ----------

export const accountPage = (notice?: string, error?: string): View =>
  render("account", "Konto", { notice, error }, "account");
